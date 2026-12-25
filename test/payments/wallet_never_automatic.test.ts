import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nextRideTakesDebts } from "../../src/payments/cardDebtPay.js";
import { dailyTry, nextDailyTries } from "../../src/payments/cardDebtRetry.js";
import { setLaterRideCards } from "../../src/payments/cardZone.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { tripWalletOffSessionAllowed, walletAgreementRequired, walletOffSessionAllowed } from "../../src/payments/walletAgreement.js";
import { PLACES, Sim, drive, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";

/**
 * Owner 2026-12-25 (money): an Apple Pay / Google Pay payment is never charged or held automatically. What is above the
 * hold at the end is the ride's debt; a booked ride's new hold is asked of the rider in the app; the daily try and "the
 * next ride takes the debt" send nothing on a wallet. A card does exactly what it did (every case beside its wallet twin).
 * The contract's walletAgreement stays off (required false) here: off never means yes.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const HOUR = 3_600_000;
const WALLETS = ["apple_pay", "google_pay"] as const;
const db = () => sim.database.db;
const pmOf = (method: string, n = "") => (method === "card" ? `pm_card__${rider.id}` : `pm_${method === "apple_pay" ? "apple" : "gp"}${n}_${rider.id}`);
const row = (id: string) => db().selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const debtsOf = (tripId: string) => db().selectFrom("rider_card_debts").selectAll().where("trip_id", "=", tripId).execute();
const sent = (op: string) => fake.ops(op).length;
const notices = async (id: string) => (await db().selectFrom("notifications").select("kind").where("subject_id", "=", rider.id).where("trip_id", "=", id).where("kind", "like", "card_%").orderBy("created_at").execute()).map((n) => n.kind);

/** An ended ride, still held: `hold` was held on the method, the price is `fare`. */
async function ended(method: string, fare: number, hold: number): Promise<string> {
  const tripId = await insertTrip(db(), rider.id, { status: "completed" });
  const pm = pmOf(method);
  const pi = (await fake.card.hold({ amountMinor: hold, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: pm, metadata: { purpose: "ride_fare", tripId }, idempotencyKey: `t:${tripId}` })).id;
  await db().updateTable("trips").set({ zone_id: "Z001", status: "completed", ended_at: sim.clock.now, payment_method: method, payment_status: "captured", fare_minor: fare, wallet_applied_minor: 0, payment_method_id: pm, payment_intent_id: pi, hold_amount_minor: hold, hold_expires_at: new Date(sim.clock.now.getTime() + 3 * 24 * HOUR), card_state: "held" }).where("trip_id", "=", tripId).execute();
  fake.calls.length = 0;
  return tripId;
}
let seq = 0;
async function debt(method: string, status: "open" | "next_payment" = "open", ageH = 30) {
  const tripId = await insertTrip(db(), rider.id, { status: "completed" });
  await db().updateTable("trips").set({ zone_id: "Z001", payment_method: method, card_state: "debt", ended_at: sim.clock.now }).where("trip_id", "=", tripId).execute();
  const id = `cdb_w_${++seq}_${tripId}`;
  await db().insertInto("rider_card_debts").values({ debt_id: id, rider_id: rider.id, trip_id: tripId, currency: "SEK", amount_minor: 700, payment_method_id: pmOf(method), retries: 0, next_retry_at: null, status, created_at: new Date(sim.clock.now.getTime() - ageH * HOUR), paid_at: null }).execute();
  return { id, tripId, row: () => db().selectFrom("rider_card_debts").selectAll().where("debt_id", "=", id).executeTakeFirstOrThrow() };
}
/** A ride booked 72 h ahead whose booking hold ends before the ride. */
async function booked(method: string): Promise<{ id: string; pickup: Date }> {
  const pickup = new Date(sim.clock.now.getTime() + 72 * HOUR);
  const when = { kind: "scheduled", scheduledAt: pickup.toISOString() };
  const quote = (await rider.quote({ categoryIds: ["economy"], ...when })).body["quotes"][0] as Json;
  const res = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], ...when, paymentMethod: method, paymentMethodId: pmOf(method) });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body["tripId"] as string;
  await db().updateTable("trips").set({ hold_expires_at: new Date(pickup.getTime() - HOUR) }).where("trip_id", "=", id).execute();
  fake.calls.length = 0;
  return { id, pickup };
}

beforeAll(async () => {
  setLaterRideCards(true);
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 }, cardDebtRetry: { enabled: true, triesPerDay: 1, maxTries: 8 } }));
  await db().updateTable("riders").set({ last_seen_zone_id: "Z001", language: "en" }).where("rider_id", "=", rider.id).execute();
  expect((await rider.post("/rider/cards", { paymentMethodId: pmOf("card"), consent: true })).status).toBe(201);
  // A card she had long before the debts below: one added after a debt gets its daily tries (card_debt_new_card.test.ts).
  const before = new Date(sim.clock.now.getTime() - 1_000 * HOUR);
  await db().updateTable("rider_cards").set({ created_at: before, consent_at: before }).where("rider_id", "=", rider.id).execute();
});
afterAll(async () => {
  setLaterRideCards(false);
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await sim.advance(60);
  for (const t of await db().selectFrom("trips").select("trip_id").where("ended_at", "is", null).execute()) {
    const res = await owner.post(`/admin/trips/${t.trip_id}/cancel`, { reasonCode: "admin_other", note: "test", expectedVersion: (await owner.trip(t.trip_id))["version"] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }
  await db().updateTable("trips").set({ card_state: "released" }).where("card_state", "=", "held").execute();
  await db().updateTable("rider_card_debts").set({ status: "waived", paid_by: null }).where("status", "in", ["open", "next_payment", "disputed"]).execute();
  await db().deleteFrom("card_job_failures").execute();
  await db().deleteFrom("rider_wallets").execute();
});

describe("the gate answers no by itself", () => {
  it("with the agreement switched off, a wallet has no yes; a card is allowed as before", async () => {
    expect(walletAgreementRequired(), "setup: off, as the contract says").toBe(false);
    for (const m of WALLETS) {
      expect(await walletOffSessionAllowed(db(), rider.id, m), m).toBe(false);
      expect(await tripWalletOffSessionAllowed(db(), await ended(m, 1_000, 1_000)), m).toBe(false);
    }
    expect(await walletOffSessionAllowed(db(), rider.id, "card")).toBe(true);
    expect(await tripWalletOffSessionAllowed(db(), await ended("card", 1_000, 1_000))).toBe(true);
  });
});

describe("the first hold: the zone's extra percent is on every method", () => {
  it.each(["card", ...WALLETS])("%s: price + 20 %% is held at booking", async (method) => {
    const quote = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0] as Json;
    const price = Number(quote["total"]["amountMinor"]);
    const res = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: method, paymentMethodId: pmOf(method) });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(fake.ops("hold").map((h) => [h["amountMinor"], h["paymentMethodId"], h["offSession"] ?? false])).toEqual([[Math.ceil(price * 1.2), pmOf(method), false]]);
  });
});

describe("the end of the ride", () => {
  it.each(["card", ...WALLETS])("%s, the price is inside the hold: captured, no charge, no debt", async (method) => {
    const id = await ended(method, 1_100, 1_200);
    await cardSweep(db(), sim.clock.now);
    expect(fake.ops("capture").map((c) => c["amountMinor"])).toEqual([1_100]);
    expect([sent("charge"), (await row(id)).card_state, (await debtsOf(id)).length]).toEqual([0, "captured", 0]);
  });

  it.each(WALLETS)("%s, the price is above the hold: the hold is captured, nothing is charged, the rest is the debt", async (method) => {
    const id = await ended(method, 3_000, 1_200);
    await cardSweep(db(), sim.clock.now);
    expect(fake.ops("capture").map((c) => c["amountMinor"])).toEqual([1_200]);
    expect(sent("charge")).toBe(0);
    expect((await row(id)).card_state).toBe("debt");
    expect((await debtsOf(id)).map((d) => Number(d.amount_minor))).toEqual([1_800]);
  });

  it.each(WALLETS)("%s, the hold is gone at Stripe: nothing is charged, the whole price is the debt", async (method) => {
    const id = await ended(method, 3_000, 3_600);
    fake.state.refuseCapture = true;
    fake.holds.at(-1)!.status = "canceled";
    await cardSweep(db(), sim.clock.now);
    expect(sent("charge")).toBe(0);
    expect((await debtsOf(id)).map((d) => Number(d.amount_minor))).toEqual([3_000]);
  });

  it("card, the price is above the hold: ONE charge of the rest, off-session, as before", async () => {
    const id = await ended("card", 3_000, 1_200);
    await cardSweep(db(), sim.clock.now);
    expect(fake.ops("charge").map((c) => [c["amountMinor"], c["paymentMethodId"], c["offSession"], c["idempotencyKey"]])).toEqual([[1_800, pmOf("card"), undefined, `ride_extra:${id}:1800`]]);
    expect([(await row(id)).card_state, (await debtsOf(id)).length]).toEqual(["captured", 0]);
  });
});

describe("a booked ride's new hold", () => {
  it.each(WALLETS)("%s: not held behind the rider's back; she is asked once and the ride says confirm; unanswered it is paid in the car", async (method) => {
    const { id, pickup } = await booked(method);
    const at = (h: number) => new Date(pickup.getTime() - h * HOUR);
    for (const h of [23, 20, 12]) await cardSweep(db(), at(h));
    expect(sent("hold")).toBe(0);
    expect(await notices(id)).toEqual(["card_confirm_needed"]);
    expect(((await rider.trip(id))["cardRenewal"] as Json | undefined)?.["state"]).toBe("confirm_needed");
    await cardSweep(db(), at(1.9));
    expect([(await row(id)).payment_method, sent("hold"), sent("charge")]).toEqual(["cash", 0, 0]);
  });

  it.each(WALLETS)("%s: her new approval in the sheet holds it, and nothing is asked any more", async (method) => {
    const { id, pickup } = await booked(method);
    const at = (h: number) => new Date(pickup.getTime() - h * HOUR);
    await cardSweep(db(), at(23));
    const fresh = pmOf(method, "_new_");
    const res = await rider.send("PATCH", `/trips/${id}`, { expectedVersion: (await rider.trip(id))["version"], paymentMethod: method, paymentMethodId: fresh });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(fake.ops("hold").map((h) => h["paymentMethodId"])).toEqual([fresh]);
    await db().updateTable("trips").set({ hold_expires_at: new Date(pickup.getTime() + 24 * HOUR) }).where("trip_id", "=", id).execute();
    expect((await rider.trip(id))["cardRenewal"]).toBeUndefined();
    await cardSweep(db(), at(1.9));
    expect([(await row(id)).payment_method, sent("hold")]).toEqual([method, 1]);
  });

  it("card: ONE new hold off-session, as before, no notice", async () => {
    const { id, pickup } = await booked("card");
    await cardSweep(db(), new Date(pickup.getTime() - 23 * HOUR));
    expect(fake.ops("hold").map((h) => [h["paymentMethodId"], h["offSession"]])).toEqual([[pmOf("card"), true]]);
    expect(await notices(id)).toEqual([]);
  });
});

describe("a going ride with nothing held whose price rose above the credit", () => {
  async function going(method: string): Promise<string> {
    const quote = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0] as Json;
    const price = Number(quote["total"]["amountMinor"]);
    await db().insertInto("rider_wallets").values({ rider_id: rider.id, currency: "SEK", balance_minor: price, updated_at: sim.clock.now }).execute();
    const res = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: method, paymentMethodId: pmOf(method) });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body["tripId"] as string;
    await driver.moveTo(PLACES.nearSergels);
    await sim.tick();
    expect((await driver.accept((await driver.offerFor(id))!)).status).toBe(200);
    await drive(driver, id, "arrived");
    await db().updateTable("trips").set({ fare_minor: price + 2_000 }).where("trip_id", "=", id).execute();
    fake.calls.length = 0;
    return id;
  }
  it.each(["card", ...WALLETS])("%s", async (method) => {
    const id = await going(method);
    await cardSweep(db(), sim.clock.now);
    const seen = [sent("hold"), sent("charge"), (await row(id)).card_state];
    expect(seen).toEqual(method === "card" ? [1, 0, "held"] : [0, 0, null]);
  });
});

describe("the debt", () => {
  it.each(WALLETS)("%s: no daily try and no promise of one; the rider pays it herself", async (method) => {
    const d = await debt(method);
    const later = new Date(sim.clock.now.getTime() + 24 * HOUR);
    expect((await nextDailyTries(db(), [{ ...(await d.row()), zone_id: "Z001" }], later)).size).toBe(0);
    expect(await dailyTry(db(), fake.card, (await d.row()) as never, later)).toBe(false);
    await cardSweep(db(), later);
    expect(sent("charge")).toBe(0);
    const paid = await rider.post(`/rider/card-debts/${d.tripId}/pay`, { paymentMethodId: pmOf("card") });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(fake.ops("charge").map((c) => [c["paymentMethodId"], c["offSession"]])).toEqual([[pmOf("card"), false]]);
    expect((await d.row()).status).toBe("paid");
  });

  it.each(WALLETS)("%s: the debt of a new ride never reads as one Movera tries again tomorrow (contract debtWallet.stateTexts)", async (method) => {
    const id = await ended(method, 3_000, 1_200);
    await cardSweep(db(), sim.clock.now);
    const wallet = await sim.request("GET", "/wallet?currency=SEK", rider.token, undefined, { headers: { "x-contract-version": "0.18.228" } });
    const shown = ((wallet.body["cardDebt"] as Json)["debts"] as Json[]).find((x) => x["tripId"] === id)!;
    expect([shown["status"], shown["stopReason"], shown["nextRetryAt"]]).toEqual(["next_payment", null, null]);
  });

  it.each(WALLETS)("%s: a debt taken out of a dispute is not set to be tried either", async (method) => {
    const d = await debt(method);
    for (const disputed of [true, false]) {
      const res = await owner.post(`/admin/payments/card-debts/${d.tripId}/dispute`, { disputed, reason: "The rider asked us to look at it" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
    expect((await d.row()).status).toBe("next_payment");
  });

  it.each(WALLETS)("%s: the next ride paid that way takes no old debt; its own money is captured", async (method) => {
    const old = await debt("card", "next_payment");
    const id = await ended(method, 1_100, 1_200);
    await cardSweep(db(), sim.clock.now);
    expect([(await row(id)).card_state, sent("charge"), (await old.row()).status]).toEqual(["captured", 0, "next_payment"]);
    expect(await nextRideTakesDebts(db(), fake.card, (await row(id)) as never, sim.clock.now)).toBe(0);
  });

  it("card: the daily try and the next card ride take the debt as before; a card ride takes a wallet ride's debt too", async () => {
    const a = await debt("card");
    const later = new Date(sim.clock.now.getTime() + 24 * HOUR);
    expect((await nextDailyTries(db(), [{ ...(await a.row()), zone_id: "Z001" }], later)).size).toBe(1);
    expect(await dailyTry(db(), fake.card, (await a.row()) as never, later)).toBe(true);
    expect((await a.row()).status).toBe("paid");
    const b = await debt("apple_pay", "next_payment");
    await ended("card", 1_100, 1_200);
    await cardSweep(db(), sim.clock.now);
    expect(fake.ops("charge").map((c) => c["paymentMethodId"])).toEqual([pmOf("card")]);
    expect((await b.row()).status).toBe("paid");
  });
});

describe("what the price tells the rider about an older debt (Quote.cardDebt: \"It is charged together with this ride\")", () => {
  const told = async (paymentMethod?: string) => {
    const body = { pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], categoryIds: ["economy"], ...(paymentMethod ? { paymentMethod } : {}) };
    await rider.get("/rider/profile"); // an expired token is refreshed first, like the app
    const res = await sim.request("POST", "/quotes", rider.token, body, { headers: { "x-contract-version": "0.18.228" } });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return (res.body["quotes"] as Json[])[0]!["cardDebt"];
  };
  it.each(WALLETS)("%s: not told, and not taken", async (method) => {
    const old = [await debt("card", "next_payment"), await debt(method, "next_payment")];
    expect(await told(method)).toBeUndefined();
    await ended(method, 1_100, 1_200);
    await cardSweep(db(), sim.clock.now);
    expect(sent("charge")).toBe(0);
    for (const d of old) expect((await d.row()).status).toBe("next_payment");
  });
  it("card: told, and taken, a wallet ride's debt too", async () => {
    const old = [await debt("card", "next_payment"), await debt("apple_pay", "next_payment")];
    expect(await told("card")).toEqual({ amountMinor: 1_400, currency: "SEK" });
    await ended("card", 1_100, 1_200);
    await cardSweep(db(), sim.clock.now);
    expect(fake.ops("charge").map((c) => c["amountMinor"])).toEqual([700, 700]);
    for (const d of old) expect((await d.row()).status).toBe("paid");
  });
  it.each([undefined, "cash"])("method %s: as before", async (method) => {
    await debt("card", "next_payment");
    expect(await told(method)).toEqual({ amountMinor: 700, currency: "SEK" });
  });
});
