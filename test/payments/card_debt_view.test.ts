import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { createVoucher, redeemVoucher } from "../../src/promotions/vouchers.js";
import { creditWallet, getWallet } from "../../src/riders/wallet.js";
import { chargeRiderFee } from "../../src/trips/ride/money.js";
import { drive, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * v0.18.228 (contract.json#debtWallet, P3 step 3): a card debt is shown as a negative Movera wallet balance (apps whose
 * X-Contract-Version is 0.18.228 or later), never blocks a booking (Q14), is never collected in the car (Q15), is paid
 * down by Movera credit at once (W3: when the debt is made and after every wallet credit), and the next in-app ride
 * shows it as Quote.cardDebt. Fails on server main 0146f7b4 (no view, no credit payment, no Quote.cardDebt).
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const NEW = { "x-contract-version": "0.18.228" };
const OLD = { "x-contract-version": "0.18.225" };
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const db = () => sim.database.db;
/** A rider call with these headers (the app's X-Contract-Version); an expired token is refreshed first, like the app. */
async function as(headers: Record<string, string>, method: string, path: string, body?: unknown) {
  const res = await sim.request(method, path, rider.token, body, { headers });
  if (res.status !== 401) return res;
  await rider.get("/rider/profile");
  return sim.request(method, path, rider.token, body, { headers });
}
const realBalance = async (currency = "SEK") => Number((await db().selectFrom("rider_wallets").select("balance_minor").where("rider_id", "=", rider.id).where("currency", "=", currency).executeTakeFirst())?.balance_minor ?? 0);
const debtRow = (tripId: string) => db().selectFrom("rider_card_debts").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
let seq = 0;

/** A card debt of `amount` on a past card ride of the rider (as settleTrip writes it). */
async function seedDebt(amount: number, o: { status?: "open" | "next_payment" | "disputed" | "paid" | "waived"; currency?: string; ageMin?: number } = {}): Promise<string> {
  await db().insertInto("rider_cards").values({ payment_method_id: `pm_card__${rider.id}`, rider_id: rider.id, brand: "visa", last4: "4242", created_at: sim.clock.now, removed_at: null, consent_at: null }).onConflict((oc) => oc.column("payment_method_id").doNothing()).execute();
  const tripId = await insertTrip(db(), rider.id, { status: "completed" });
  const at = new Date(sim.clock.now.getTime() - (o.ageMin ?? 60) * 60_000 - ++seq);
  await db().updateTable("trips").set({ payment_method: "card", currency: o.currency ?? "SEK", card_state: "debt", ended_at: at }).where("trip_id", "=", tripId).execute();
  await db().insertInto("rider_card_debts").values({ debt_id: `cdb_v_${tripId}`, rider_id: rider.id, trip_id: tripId, currency: o.currency ?? "SEK", amount_minor: amount, payment_method_id: `pm_card__${rider.id}`, retries: 0, next_retry_at: null, status: o.status ?? "open", created_at: at, paid_at: null }).execute();
  return tripId;
}
/** Money into the real wallet without any card-debt logic (the old voucher write, used only to set up a balance). */
const rawCredit = (amount: number, currency = "SEK") => sql`INSERT INTO rider_wallets (rider_id, currency, balance_minor, updated_at) VALUES (${rider.id}, ${currency}, ${amount}, now()) ON CONFLICT (rider_id, currency) DO UPDATE SET balance_minor = rider_wallets.balance_minor + ${amount}`.execute(db());
async function feeOwed(amount: number): Promise<string> {
  const tripId = await insertTrip(db(), rider.id, { status: "no_show" });
  const trip = await db().selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  await db().transaction().execute((trx) => chargeRiderFee(trx, trip, "no_show", sek(amount), sim.clock.now));
  return tripId;
}
/** CountryRules of standard-SE as live with this maxRiderDebt (as test/trips/debt_model_j8.test.ts). */
async function maxDebt(amountMinor: number) {
  await db().deleteFrom("config_live").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
  await db().insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 1, document: JSON.stringify({ country: "SE", currency: "SEK", maxRiderDebt: sek(amountMinor) }), published_at: sim.clock.now, published_by: null }).execute();
}
async function adminCredit(amount: number) {
  const version = (await db().selectFrom("riders").select("version").where("rider_id", "=", rider.id).executeTakeFirstOrThrow()).version;
  const res = await owner.post(`/admin/riders/${rider.id}/wallet-credit`, { expectedVersion: version, amount: sek(amount), reason: "goodwill" });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
}

/** One cash ride from booking to complete; what the driver's app got on the way. */
async function cashRide(): Promise<{ tripId: string; offer: Json; trip: Json; preview: Json; done: Json }> {
  await driver.moveTo(PLACES.nearSergels);
  await sim.advance(5);
  await driver.moveTo(PLACES.nearSergels);
  const { tripId } = await rider.book();
  await sim.tick();
  const offer = (await driver.offerFor(tripId))!;
  expect((await driver.accept(offer)).status).toBe(200);
  await drive(driver, tripId, "in_trip");
  const trip = await driver.trip(tripId);
  await sim.advance(60);
  await driver.moveTo(PLACES.medborgar);
  await sim.advance(17 * 60);
  await driver.moveTo(PLACES.medborgar);
  const preview = (await driver.get(`/driver/trips/${tripId}/complete-preview`)).body;
  const done = await driver.command(tripId, "complete");
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  return { tripId, offer, trip, preview, done: done.body };
}
/** A driver payload with the per-ride ids, times and versions taken out (they differ between any two rides). */
function shape(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(shape);
  if (x && typeof x === "object") {
    return Object.fromEntries(Object.entries(x as Record<string, unknown>).filter(([k]) => !/(Id|At|Until|version|Version|eta|Eta|expires|seconds|Seconds|code|Code|events|polyline|Polyline|number|Number|Url|From)$/.test(k) && !/^(tripId|offerId|id|version|receiptNumber|pin)$/.test(k)).map(([k, v]) => [k, shape(v)]));
  }
  return x;
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
  await db().updateTable("riders").set({ last_seen_zone_id: "Z001" }).where("rider_id", "=", rider.id).execute();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await sim.advance(60);
  await db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  await db().updateTable("trips").set({ card_state: "released" }).where("card_state", "=", "held").execute();
  await db().updateTable("rider_card_debts").set({ status: "waived" }).where("status", "in", ["open", "next_payment", "disputed"]).execute();
  await db().updateTable("rider_fees").set({ status: "waived", settled_in_wallet: true }).where("status", "=", "owed").execute();
  await db().deleteFrom("rider_wallets").execute();
  await db().deleteFrom("config_live").where("doc", "=", "country_rules").execute();
});

describe("Q14: a card debt never blocks a booking", () => {
  it("a 2,000 kr card debt (above the floor and maxRiderDebt): a cash ride and a booked cash ride are booked", async () => {
    await seedDebt(200_000);
    const live = await rider.book();
    expect(live.res.status).toBe(201);
    const at = new Date(sim.clock.now.getTime() + 2 * 86_400_000).toISOString();
    const quote = await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at });
    expect(quote.status, JSON.stringify(quote.body)).toBe(201);
    const booked = await rider.post("/trips", { quoteId: quote.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "cash" });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    expect(await realBalance()).toBe(0);
  });
  it("an old pay-in-car fee debt at the max still answers rider_debt_above_max", async () => {
    await seedDebt(200_000);
    await maxDebt(10_000);
    await feeOwed(10_000);
    const quotes = await rider.quote({ categoryIds: ["economy"] });
    const res = await rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "cash" });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ reason: "rider_debt_above_max", details: ["debt:10000 SEK", "max:10000 SEK"] });
  });
});

describe("Q15: a card debt is never collected in the car", () => {
  it("a cash ride with a 2,000 kr card debt: the driver sees exactly what he sees without it; no outstanding_fee; profile outstanding unchanged", async () => {
    const plain = await cashRide();
    const profileBefore = (await rider.get("/rider/profile")).body;
    await seedDebt(200_000);
    const withDebt = await cashRide();
    expect(shape(withDebt.offer)).toEqual(shape(plain.offer));
    expect(shape(withDebt.trip)).toEqual(shape(plain.trip));
    expect(shape(withDebt.preview)).toEqual(shape(plain.preview));
    expect(shape(withDebt.done)).toEqual(shape(plain.done));
    expect(withDebt.done["cashToCollect"]).toEqual(plain.done["cashToCollect"]);
    expect(withDebt.preview["cashDue"]).toEqual(plain.preview["cashDue"]);
    expect((withDebt.done["fareLines"] as Array<{ code: string }>).map((l) => l.code)).not.toContain("outstanding_fee");
    const profileAfter = (await rider.get("/rider/profile")).body;
    expect([profileAfter["outstanding"], profileAfter["outstandingByCurrency"]]).toEqual([profileBefore["outstanding"], profileBefore["outstandingByCurrency"]]);
    expect(await realBalance()).toBe(0);
  });
  it("an old fee debt is still collected in the car (beside a card debt)", async () => {
    await seedDebt(200_000);
    await feeOwed(4_000);
    const ride = await cashRide();
    expect(ride.done["fareLines"]).toEqual(expect.arrayContaining([expect.objectContaining({ code: "outstanding_fee", amount: sek(4_000) })]));
    expect((await debtRow((await db().selectFrom("rider_card_debts").select("trip_id").where("rider_id", "=", rider.id).where("status", "=", "open").executeTakeFirstOrThrow()).trip_id)).amount_minor).toBe("200000");
  });
});

describe("the real wallet is never changed by making a card debt", () => {
  it("settle makes a 2,000 kr debt: rider_wallets untouched, no floor error", async () => {
    const tripId = (await rider.book()).tripId;
    const pi = (await fake.card.hold({ amountMinor: 1000, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: `pm_card__${rider.id}`, metadata: { purpose: "ride_fare", tripId }, idempotencyKey: `t:${tripId}` })).id;
    await db().updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_method: "card", payment_status: "captured", fare_minor: 201_000, wallet_applied_minor: 0, payment_method_id: `pm_card__${rider.id}`, payment_intent_id: pi, hold_amount_minor: 1000, hold_expires_at: new Date(sim.clock.now.getTime() + 86_400_000), card_state: "held" }).where("trip_id", "=", tripId).execute();
    fake.state.declineCharge = true;
    await cardSweep(db(), sim.clock.now);
    expect((await debtRow(tripId)).amount_minor).toBe("200000");
    expect(await db().selectFrom("rider_wallets").selectAll().where("rider_id", "=", rider.id).execute()).toEqual([]);
    expect(await db().selectFrom("wallet_entries").select("kind").where("trip_id", "=", tripId).execute()).toEqual([]);
  });
});

describe("GET /wallet: the shown balance (debtWallet.shownBalance / olderApps)", () => {
  it("0.18.228: balance = real − (open + next_payment); disputed listed, not counted; a currency with only a card debt is listed", async () => {
    const a = await seedDebt(3_000, { ageMin: 300 });
    const b = await seedDebt(2_000, { status: "next_payment", ageMin: 200 });
    const c = await seedDebt(1_500, { status: "disputed", ageMin: 100 });
    await seedDebt(900, { status: "paid" });
    await seedDebt(700, { currency: "EUR" });
    const w = (await as(NEW, "GET", "/wallet?currency=SEK")).body;
    expect(w["balance"]).toEqual(sek(-5_000));
    expect(w["balances"]).toEqual([{ amountMinor: -700, currency: "EUR" }, sek(-5_000)]);
    expect(w["cardDebt"]["total"]).toEqual(sek(5_000));
    expect((w["cardDebt"]["debts"] as Json[]).map((d) => [d["tripId"], d["status"], d["amount"]])).toEqual([[a, "open", sek(3_000)], [b, "next_payment", sek(2_000)], [c, "disputed", sek(1_500)]]);
    expect(w["cardDebt"]["debts"][0]).toMatchObject({ tries: 0, maxTries: 8, lastTryAt: null, lastResult: null, stopReason: null, paymentMethodLast4: "4242" });
  });
  it("only a disputed debt: balance = real, cardDebt.total 0 is absent but the debt is listed", async () => {
    await rawCredit(4_000);
    const c = await seedDebt(1_500, { status: "disputed" });
    const w = (await as(NEW, "GET", "/wallet?currency=SEK")).body;
    expect(w["balance"]).toEqual(sek(4_000));
    expect(w["cardDebt"]["total"]).toEqual(sek(0));
    expect((w["cardDebt"]["debts"] as Json[]).map((d) => d["tripId"])).toEqual([c]);
  });
  it("an older app (0.18.225) and an app without X-Contract-Version: exactly today's body", async () => {
    await seedDebt(3_000);
    const today = JSON.parse(JSON.stringify(await getWallet(db(), rider.id, "SEK", "SEK")));
    expect((await as(OLD, "GET", "/wallet?currency=SEK")).body).toEqual(today);
    expect((await as({}, "GET", "/wallet?currency=SEK")).body).toEqual(today);
    expect(today["balance"]).toEqual(sek(0));
  });
});

describe("W3: Movera credit pays the card debt", () => {
  const entries = async () => (await db().selectFrom("wallet_entries").select(["kind", "amount_minor", "trip_id"]).where("rider_id", "=", rider.id).where("kind", "=", "card_debt_paid").orderBy("at").orderBy("entry_id").execute()).map((e) => [e.kind, Number(e.amount_minor), e.trip_id]);
  beforeEach(async () => {
    await db().deleteFrom("wallet_entries").where("rider_id", "=", rider.id).execute();
    await db().deleteFrom("notifications").where("subject_id", "=", rider.id).where("kind", "=", "card_debt_paid_by_credit").execute();
  });

  it("when the debt is made (settle): a real balance pays it at once; notice paidByCredit", async () => {
    await rawCredit(5_000);
    const tripId = (await rider.book()).tripId;
    const pi = (await fake.card.hold({ amountMinor: 1_500, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: `pm_card__${rider.id}`, metadata: { purpose: "ride_fare", tripId }, idempotencyKey: `t:${tripId}` })).id;
    await db().updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_method: "card", payment_status: "captured", fare_minor: 4_500, wallet_applied_minor: 0, payment_method_id: `pm_card__${rider.id}`, payment_intent_id: pi, hold_amount_minor: 1_500, hold_expires_at: new Date(sim.clock.now.getTime() + 86_400_000), card_state: "held" }).where("trip_id", "=", tripId).execute();
    fake.state.declineCharge = true;
    await cardSweep(db(), sim.clock.now);
    expect(await debtRow(tripId)).toMatchObject({ status: "paid", paid_by: "credit", amount_minor: "3000" });
    expect(await realBalance()).toBe(2_000);
    expect(await entries()).toEqual([["card_debt_paid", -3_000, tripId]]);
    const notice = await db().selectFrom("notifications").select(["kind", "body", "deep_link"]).where("subject_id", "=", rider.id).where("kind", "=", "card_debt_paid_by_credit").execute();
    expect(notice).toHaveLength(1);
    expect(notice[0]!.deep_link).toBe("movera-rider://wallet");
  });
  it("admin wallet credit: pays the oldest debt first, then part of the next", async () => {
    const old = await seedDebt(1_500, { ageMin: 300 });
    const young = await seedDebt(2_000, { status: "next_payment", ageMin: 100 });
    await adminCredit(2_500);
    expect(await debtRow(old)).toMatchObject({ status: "paid", paid_by: "credit" });
    expect(await debtRow(young)).toMatchObject({ status: "next_payment", amount_minor: "1000" });
    expect(await realBalance()).toBe(0);
    expect((await entries()).map((e) => JSON.stringify(e)).sort()).toEqual([["card_debt_paid", -1_500, old], ["card_debt_paid", -1_000, young]].map((e) => JSON.stringify(e)).sort());
  });
  it("a disputed debt is not touched; a real balance of 0 or below pays nothing", async () => {
    const disputed = await seedDebt(3_000, { status: "disputed" });
    await adminCredit(5_000);
    expect(await debtRow(disputed)).toMatchObject({ status: "disputed", amount_minor: "3000" });
    expect(await realBalance()).toBe(5_000);
    await db().deleteFrom("rider_wallets").execute();
    await feeOwed(2_000);
    const open = await seedDebt(1_000);
    await db().transaction().execute((trx) => creditWallet(trx, rider.id, sek(1_000), null, sim.clock.now, "adjustment"));
    expect(await realBalance()).toBe(-1_000);
    expect(await debtRow(open)).toMatchObject({ status: "open", amount_minor: "1000" });
  });
  it("two credits at the same time never pay the same debt twice", async () => {
    const t = await seedDebt(5_000);
    await Promise.all([1, 2].map(() => db().transaction().execute((trx) => creditWallet(trx, rider.id, sek(3_000), null, sim.clock.now, "adjustment"))));
    expect(await debtRow(t)).toMatchObject({ status: "paid", paid_by: "credit" });
    expect(await realBalance()).toBe(1_000);
    expect((await entries()).reduce((s, e) => s + (e[1] as number), 0)).toBe(-5_000);
  });
  it("a refund the rider puts in the wallet pays the debt", async () => {
    const t = await seedDebt(2_000);
    const paid = await insertTrip(db(), rider.id, { status: "completed" });
    await db().updateTable("trips").set({ zone_id: "Z001" }).where("trip_id", "=", paid).execute();
    await db().insertInto("refunds").values({ refund_id: `rfd_${paid}`, trip_id: paid, rider_id: rider.id, currency: "SEK", amount_minor: 3_000, reason: "test", status: "done", created_by: "adm_test", created_at: sim.clock.now } as never).execute();
    const res = await rider.post(`/rider/refunds/rfd_${paid}/destination`, { method: "wallet" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await debtRow(t)).toMatchObject({ status: "paid", paid_by: "credit" });
    expect(await realBalance()).toBe(1_000);
  });
  it("a voucher pays the debt", async () => {
    const t = await seedDebt(2_000);
    const local = (d: Date) => d.toISOString().slice(0, 16);
    const marketing = { subjectId: "adm_marketing", role: "content", perms: ["riders.promotions"] };
    await db().transaction().execute((trx) => createVoucher(trx, marketing as never, { code: `DEBT-${++seq}`, country: "SE", currency: "SEK", timeZone: "UTC", amountMinor: 5_000, maxUsesTotal: 10, budgetMinor: 100_000, startsLocal: local(new Date(sim.clock.now.getTime() - 86_400_000)), endsLocal: local(new Date(sim.clock.now.getTime() + 86_400_000)) }, sim.clock.now));
    await db().transaction().execute((trx) => redeemVoucher(trx, rider.id, `DEBT-${seq}`, sim.clock.now));
    expect(await debtRow(t)).toMatchObject({ status: "paid", paid_by: "credit" });
    expect(await realBalance()).toBe(3_000);
  });
  it("an admin reverse no-show that puts a paid fee back in the wallet pays the debt", async () => {
    const fee = await feeOwed(2_500);
    await adminCredit(2_500);
    expect(await realBalance()).toBe(0);
    const t = await seedDebt(2_000);
    const version = (await owner.trip(fee))["version"];
    const res = await owner.post(`/admin/trips/${fee}/reverse-no-show`, { expectedVersion: version, reason: "driver was wrong" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await debtRow(t)).toMatchObject({ status: "paid", paid_by: "credit" });
    expect(await realBalance()).toBe(500);
  });
  it("the card sweep heals a debt left open beside a real balance (a crash between the debt and the credit step)", async () => {
    await rawCredit(4_000);
    const t = await seedDebt(1_000);
    await cardSweep(db(), sim.clock.now);
    expect(await debtRow(t)).toMatchObject({ status: "paid", paid_by: "credit" });
    expect(await realBalance()).toBe(3_000);
  });
});

describe("Quote.cardDebt (debtWallet.nextRide)", () => {
  it("0.18.228: the open + next_payment debts of the quote's currency; disputed and other currencies not; walletDebt unchanged", async () => {
    await seedDebt(3_000);
    await seedDebt(2_000, { status: "next_payment" });
    await seedDebt(1_500, { status: "disputed" });
    await seedDebt(700, { currency: "EUR" });
    await feeOwed(1_200);
    const q = (await as(NEW, "POST", "/quotes", { pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], categoryIds: ["economy"] })).body["quotes"][0];
    expect(q["cardDebt"]).toEqual(sek(5_000));
    expect(q["walletDebt"]).toEqual(sek(1_200));
  });
  it("absent when none, and for an older app", async () => {
    const none = (await as(NEW, "POST", "/quotes", { pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], categoryIds: ["economy"] })).body["quotes"][0];
    expect(none).not.toHaveProperty("cardDebt");
    await seedDebt(3_000);
    const old = (await as(OLD, "POST", "/quotes", { pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], categoryIds: ["economy"] })).body["quotes"][0];
    expect(old).not.toHaveProperty("cardDebt");
  });
});

describe("contracts fixtures/card_debt_wallet.json replayed on the server", () => {
  const fx = JSON.parse(readFileSync(join(CONTRACTS_DIR, "fixtures/card_debt_wallet.json"), "utf8")) as {
    shownBalance: Array<{ id: string; real: number; debts: Array<{ tripId: string; amount: number; status: "open" | "next_payment" | "disputed" | "paid" | "waived" }>; contractVersion: string | null; expect: { balance: number; cardDebtTotal: number | null; listed: string[] } }>;
    creditPays: Array<{ id: string; real: number; debts: Array<{ tripId: string; amount: number; status: "open" | "next_payment" | "disputed"; createdAt: string }>; expect: { real: number; debts: Array<{ tripId: string; amount: number; status: string; paidBy: string | null }>; entries: Array<{ amount: number; tripId: string }> } }>;
    noBlock: Array<{ id: string; cardDebt: number; realBalance: number; maxRiderDebt: number; method: string; expect: string }>;
    noCash: Array<{ id: string; cardDebt: number; realBalance: number; fare: number; method: string; expect: { cashToCollect: number; outstandingFee: number; cardDebtAfter: number } }>;
  };
  for (const x of fx.shownBalance) {
    it(`shownBalance ${x.id}`, async () => {
      if (x.real) await rawCredit(x.real);
      const ids = new Map<string, string>();
      for (const [i, d] of x.debts.entries()) ids.set(d.tripId, await seedDebt(d.amount, { status: d.status, ageMin: 100 - i }));
      const headers: Record<string, string> = x.contractVersion ? { "x-contract-version": x.contractVersion } : {};
      const w = (await as(headers, "GET", "/wallet?currency=SEK")).body;
      expect(w["balance"]).toEqual(sek(x.expect.balance));
      expect(w["cardDebt"]?.["total"]?.["amountMinor"] || null).toBe(x.expect.cardDebtTotal);
      expect(((w["cardDebt"]?.["debts"] ?? []) as Json[]).map((d) => d["tripId"])).toEqual(x.expect.listed.map((t) => ids.get(t)));
    });
  }
  for (const x of fx.creditPays) {
    it(`creditPays ${x.id}`, async () => {
      await db().deleteFrom("wallet_entries").where("rider_id", "=", rider.id).execute();
      const ids = new Map<string, string>();
      // The fixture's createdAt order is kept: an older debt is seeded further in the past.
      const order = [...x.debts].sort((p, q) => p.createdAt.localeCompare(q.createdAt));
      for (const d of x.debts) ids.set(d.tripId, await seedDebt(d.amount, { status: d.status, ageMin: 1000 - order.indexOf(d) * 100 }));
      // The real balance arrives as a wallet credit (the credit path pays at once).
      if (x.real > 0) await db().transaction().execute((trx) => creditWallet(trx, rider.id, sek(x.real), null, sim.clock.now, "adjustment"));
      else if (x.real < 0) await feeOwed(-x.real);
      expect(await realBalance()).toBe(x.expect.real);
      for (const d of x.expect.debts) {
        const row = await debtRow(ids.get(d.tripId)!);
        expect([d.status === "paid" ? 0 : Number(row.amount_minor), row.status, row.paid_by ?? null], d.tripId).toEqual([d.status === "paid" ? 0 : d.amount, d.status, d.paidBy]);
      }
      const made = (await db().selectFrom("wallet_entries").select(["amount_minor", "trip_id"]).where("rider_id", "=", rider.id).where("kind", "=", "card_debt_paid").orderBy("at").orderBy("entry_id").execute()).map((e) => ({ amount: Number(e.amount_minor), tripId: e.trip_id }));
      // Same-millisecond entries have no stable id order: compared as a set (oldest-first is proven by the debt states above).
      const key = (e: { amount: number; tripId: string | null | undefined }) => `${e.tripId}:${e.amount}`;
      expect(made.map(key).sort()).toEqual(x.expect.entries.map((e) => ({ amount: e.amount, tripId: ids.get(e.tripId) })).map(key).sort());
    });
  }
  for (const x of fx.noCash.filter((c) => c.method === "cash")) {
    it(`noCash ${x.id}`, async () => {
      const t = await seedDebt(x.cardDebt);
      if (x.realBalance < 0) await feeOwed(-x.realBalance);
      const ride = await cashRide();
      const fare = (ride.done["fareLines"] as Array<{ code: string; amount: { amountMinor: number } }>).filter((l) => l.code !== "outstanding_fee").reduce((s, l) => s + l.amount.amountMinor, 0);
      const fee = (ride.done["fareLines"] as Array<{ code: string; amount: { amountMinor: number } }>).find((l) => l.code === "outstanding_fee")?.amount.amountMinor ?? 0;
      expect({ cashExtra: (ride.done["cashToCollect"] as { amountMinor: number }).amountMinor - fare, outstandingFee: fee, cardDebtAfter: Number((await debtRow(t)).amount_minor) })
        .toEqual({ cashExtra: x.expect.cashToCollect - x.fare, outstandingFee: x.expect.outstandingFee, cardDebtAfter: x.expect.cardDebtAfter });
    });
  }
  for (const x of fx.noBlock) {
    it(`noBlock ${x.id}`, async () => {
      await maxDebt(x.maxRiderDebt);
      if (x.cardDebt) await seedDebt(x.cardDebt);
      if (x.realBalance < 0) await db().transaction().execute(async (trx) => {
        const tripId = await insertTrip(trx as never, rider.id, { status: "no_show" });
        const trip = await trx.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
        await chargeRiderFee(trx, trip, "no_show", sek(-x.realBalance), sim.clock.now);
      });
      if (x.method !== "cash") return; // card bookings are covered by the card tests; the rule under test is maxRiderDebt
      const quotes = await rider.quote({ categoryIds: ["economy"] });
      const res = await rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "cash" });
      expect(res.status === 201 ? "booked" : res.body["reason"]).toBe(x.expect);
    });
  }
});

describe("Fable F1: GET /wallet/entries and the card_debt_paid kind (debtWallet.olderApps)", () => {
  it("0.18.228 sees card_debt_paid; an older app and no X-Contract-Version see charge; other kinds unchanged", async () => {
    await db().deleteFrom("wallet_entries").where("rider_id", "=", rider.id).execute();
    await feeOwed(500);
    const t = await seedDebt(1_000);
    await adminCredit(3_000);
    const kinds = async (headers: Record<string, string>) => ((await as(headers, "GET", "/wallet/entries?limit=50")).body["items"] as Json[]).map((e) => [e["kind"], e["amount"]["amountMinor"], e["tripId"] ?? null]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const fresh = await kinds(NEW);
    expect(fresh).toEqual(expect.arrayContaining([["card_debt_paid", -1_000, t], ["fee", -500, expect.any(String)], ["adjustment", 3_000, null]]));
    const old = await kinds(OLD);
    expect(old).toEqual(fresh.map((e) => (e[0] === "card_debt_paid" ? ["charge", e[1], e[2]] : e)).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
    expect(await kinds({})).toEqual(old);
  });
});

describe("Fable F2: credit taken by a card debt while a ride with the wallet reserved is running", () => {
  const onCard = () => sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
  async function runningRide(method: "cash" | "card") {
    await driver.moveTo(PLACES.nearSergels);
    await sim.advance(5);
    await driver.moveTo(PLACES.nearSergels);
    const pm = `pm_card__${rider.id}`;
    if (method === "card") {
      await onCard();
      const there = await db().selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", pm).where("removed_at", "is", null).where("consent_at", "is not", null).executeTakeFirst();
      if (!there) {
        await db().deleteFrom("rider_cards").where("payment_method_id", "=", pm).execute();
        expect((await rider.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBe(201);
      }
    }
    const quotes = await rider.quote({ categoryIds: ["economy"] });
    const booked = await rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: method, ...(method === "card" ? { paymentMethodId: pm } : {}) });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const tripId = booked.body["tripId"] as string;
    await sim.tick();
    const offer = (await driver.offerFor(tripId))!;
    expect((await driver.accept(offer)).status).toBe(200);
    await drive(driver, tripId, "in_trip");
    return tripId;
  }
  async function finish(tripId: string) {
    await sim.advance(60);
    await driver.moveTo(PLACES.medborgar);
    await sim.advance(17 * 60);
    await driver.moveTo(PLACES.medborgar);
    const done = await driver.command(tripId, "complete");
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    return done.body;
  }
  for (const method of ["cash", "card"] as const) {
    it(`${method}: the ride completes, the wallet never goes below 0, the ${method === "cash" ? "cash" : "card"} part is the rest`, async () => {
      await rawCredit(5_000);
      const tripId = await runningRide(method);
      const reserved = Number((await db().selectFrom("trips").select("wallet_applied_minor").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).wallet_applied_minor ?? 0);
      expect(reserved).toBeGreaterThan(0);
      // A card debt of 4,500 is made now; the credit pays it at once (the wallet keeps 500).
      const t = await seedDebt(4_500);
      const { payCardDebtWithCredit } = await import("../../src/payments/cardDebtWallet.js");
      await payCardDebtWithCredit(db(), rider.id, "SEK", sim.clock.now);
      expect(await debtRow(t)).toMatchObject({ status: "paid", paid_by: "credit" });
      expect(await realBalance()).toBe(500);
      const done = await finish(tripId);
      const trip = await db().selectFrom("trips").select(["fare_minor", "wallet_applied_minor", "cash_collected_minor", "card_state"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
      expect(await realBalance()).toBeGreaterThanOrEqual(0);
      expect(Number(trip.wallet_applied_minor)).toBe(Math.min(500, Number(trip.fare_minor)));
      if (method === "cash") {
        expect((done["cashToCollect"] as { amountMinor: number }).amountMinor).toBe(Number(trip.fare_minor) - Number(trip.wallet_applied_minor));
      } else {
        fake.reset();
        await cardSweep(db(), sim.clock.now);
        const captured = fake.ops("capture").reduce((s, c) => s + Number(c["amountMinor"]), 0) + fake.ops("charge").reduce((s, c) => s + Number(c["amountMinor"]), 0);
        expect(captured).toBe(Number(trip.fare_minor) - Number(trip.wallet_applied_minor));
      }
    });
  }
});
