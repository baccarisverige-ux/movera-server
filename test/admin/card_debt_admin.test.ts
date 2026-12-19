import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";
import { insertTrip } from "../support/seed.js";
import { cardFake } from "../payments/cardFake.js";

/**
 * v0.18.228 (contract.json#debtWallet.admin / disputed / settings; P3 step 6): the admin sees each card debt's tries,
 * stop reason, dispute and the rider's shown balance; a negative-balance list; pauses / resumes a debt (disputed, with a
 * reason, audited); RiderAppConfig.cardDebtRetry is validated on save. Fails on server d9a31d55.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
let finance: Admin;
let viewer: Admin;
let elsewhere: Admin;
const H = 3_600_000;
const db = () => sim.database.db;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const pm = () => `pm_card__${rider.id}`;
let seq = 0;

async function debt(amount = 700, o: { status?: "open" | "next_payment" | "disputed" | "paid"; paidBy?: string | null; zone?: string } = {}): Promise<{ id: string; tripId: string }> {
  const tripId = await insertTrip(db(), rider.id, { status: "completed" });
  await db().updateTable("trips").set({ zone_id: o.zone ?? "Z001", payment_method: "card", card_state: "debt" }).where("trip_id", "=", tripId).execute();
  const id = `cdb_a_${++seq}_${tripId}`;
  await db().insertInto("rider_card_debts").values({ debt_id: id, rider_id: rider.id, trip_id: tripId, currency: "SEK", amount_minor: amount, payment_method_id: pm(), retries: 0, next_retry_at: null, status: o.status ?? "open", created_at: new Date(sim.clock.now.getTime() - 2 * H - ++seq), paid_at: null, paid_by: o.paidBy ?? null }).execute();
  return { id, tripId };
}
async function tryRow(debtId: string, n: number, o: { result?: string; decline?: string | null; advice?: string | null; kind?: string } = {}) {
  await db().insertInto("rider_card_debt_tries").values({ debt_id: debtId, n, kind: (o.kind ?? "daily") as never, payment_method_id: pm(), off_session: true, result: (o.result ?? "declined") as never, decline_code: o.decline === undefined ? "insufficient_funds" : o.decline, advice_code: o.advice ?? null, op_key: `seed:${debtId}:${n}`, at: new Date(sim.clock.now.getTime() - (10 - n) * 60_000) }).execute();
}
const debtOf = (id: string) => db().selectFrom("rider_card_debts").selectAll().where("debt_id", "=", id).executeTakeFirstOrThrow();
const overview = async (who: Admin = finance) => (await who.get("/admin/payments/card")).body;
const dispute = (tripId: string, body: Json, who: Admin = finance, key?: string) => who.post(`/admin/payments/card-debts/${tripId}/dispute`, body, key);

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
  finance = await sim.admin("finance");
  viewer = await sim.admin("viewer");
  elsewhere = await sim.admin("finance", ["Z002"]);
  await db().updateTable("riders").set({ last_seen_zone_id: "Z001", language: "en" }).where("rider_id", "=", rider.id).execute();
  await db().insertInto("rider_cards").values({ payment_method_id: pm(), rider_id: rider.id, brand: "visa", last4: "4242", created_at: sim.clock.now, removed_at: null, consent_at: sim.clock.now }).execute();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await sim.advance(60);
  await db().updateTable("rider_card_debts").set({ status: "waived", paid_by: null }).where("status", "in", ["open", "next_payment", "disputed"]).execute();
  await db().deleteFrom("rider_wallets").execute();
});

describe("GET /admin/payments/card: tries, stop reason, dispute, shown balance, negative balances", () => {
  it("each debt carries its tries list, maxTries, stopReason, disputedReason, shownBalance; disputed is a status", async () => {
    const a = await debt(700);
    await tryRow(a.id, 1);
    await tryRow(a.id, 2, { decline: "generic_decline", advice: "do_not_try_again" });
    await db().updateTable("rider_card_debts").set({ status: "next_payment", stop_reason: "do_not_try_again" }).where("debt_id", "=", a.id).execute();
    const b = await debt(300, { status: "disputed" });
    await db().updateTable("rider_card_debts").set({ disputed_reason: "rider says the ride was cancelled", disputed_at: sim.clock.now, disputed_by: "adm_x" }).where("debt_id", "=", b.id).execute();
    await db().insertInto("rider_wallets").values({ rider_id: rider.id, currency: "SEK", balance_minor: 100, updated_at: sim.clock.now }).execute();
    const o = await overview();
    const da = (o["debts"] as Json[]).find((d) => d["tripId"] === a.tripId)!;
    expect(da).toMatchObject({ status: "next_payment", maxTries: 8, stopReason: "do_not_try_again", disputedReason: null, shownBalance: sek(100 - 700) });
    expect((da["tries"] as Json[]).map((t) => [t["n"], t["kind"], t["result"], t["declineCode"], t["adviceCode"], t["paymentMethodLast4"]])).toEqual([[1, "daily", "declined", "insufficient_funds", null, "4242"], [2, "daily", "declined", "generic_decline", "do_not_try_again", "4242"]]);
    expect((o["debts"] as Json[]).find((d) => d["tripId"] === b.tripId)).toMatchObject({ status: "disputed", disputedReason: "rider says the ride was cancelled", tries: [] });
  });
  it("negativeBalances: real balance, card debt (open + next_payment), disputed apart, shown balance below 0; within the admin's zones", async () => {
    await debt(3_000);
    await debt(500, { status: "next_payment" });
    await debt(700, { status: "disputed" });
    await db().insertInto("rider_wallets").values({ rider_id: rider.id, currency: "SEK", balance_minor: 1_000, updated_at: sim.clock.now }).execute();
    const row = ((await overview())["negativeBalances"] as Json[]).find((r) => r["riderId"] === rider.id);
    expect(row).toMatchObject({ currency: "SEK", realBalance: sek(1_000), cardDebt: sek(3_500), disputed: sek(700), shownBalance: sek(-2_500) });
    expect(((await overview(elsewhere))["negativeBalances"] as Json[]).find((r) => r["riderId"] === rider.id)).toBeUndefined();
    expect(((await overview(elsewhere))["debts"] as Json[]).length).toBe(0);
  });
  it("a rider whose only card debt is disputed (shown balance 0) is not in negativeBalances", async () => {
    await debt(700, { status: "disputed" });
    expect(((await overview())["negativeBalances"] as Json[]).find((r) => r["riderId"] === rider.id)).toBeUndefined();
  });
});

describe("POST /admin/payments/card-debts/{tripId}/dispute", () => {
  it("disputed true: open -> disputed (+ reason, at, by), audited card_debt.dispute with before / after; the same Idempotency-Key replays", async () => {
    const a = await debt();
    const key = `dispute-key-${++seq}-abcdefgh`;
    const res = await dispute(a.tripId, { disputed: true, reason: "rider objects to the waiting time" }, finance, key);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ tripId: a.tripId, status: "disputed" });
    expect(await debtOf(a.id)).toMatchObject({ status: "disputed", disputed_reason: "rider objects to the waiting time", disputed_by: finance.id });
    const again = await dispute(a.tripId, { disputed: true, reason: "rider objects to the waiting time" }, finance, key);
    expect(again.status).toBe(200);
    const audits = await db().selectFrom("admin_audit").select(["action", "admin_id", "target_id", "detail"]).where("action", "=", "card_debt.dispute").where("target_id", "=", a.tripId).execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ admin_id: finance.id, detail: expect.objectContaining({ disputed: true, reason: "rider objects to the waiting time", before: "open", after: "disputed", debtId: a.id }) });
  });
  it("refused: a role without finance.edit 403; an admin outside the trip's zone 404 card_debt_not_found (as a missing trip); short reason 400; paid 409 card_debt_not_open", async () => {
    const a = await debt();
    expect((await dispute(a.tripId, { disputed: true, reason: "because" }, viewer)).status).toBe(403);
    const out = await dispute(a.tripId, { disputed: true, reason: "because" }, elsewhere);
    expect([out.status, out.body["reason"]]).toEqual([404, "card_debt_not_found"]);
    const missing = await dispute("trp_does_not_exist", { disputed: true, reason: "because" });
    expect([missing.status, missing.body["reason"]]).toEqual([404, "card_debt_not_found"]);
    expect((await dispute(a.tripId, { disputed: true, reason: "no" })).status).toBe(400);
    const p = await debt(700, { status: "paid" });
    expect((await dispute(p.tripId, { disputed: true, reason: "because" })).body["reason"]).toBe("card_debt_not_open");
    expect((await debtOf(a.id)).status).toBe("open");
  });
  it("a try running now (live claim): 409 card_job_running; a dead claim is no obstacle", async () => {
    const a = await debt(700, { paidBy: `claim:daily:${sim.clock.now.getTime() + H}:card_debt:x:0` });
    expect((await dispute(a.tripId, { disputed: true, reason: "because" })).body["reason"]).toBe("card_job_running");
    const b = await debt(700, { paidBy: `claim:daily:${sim.clock.now.getTime() - H}:card_debt:y:0` });
    expect((await dispute(b.tripId, { disputed: true, reason: "because" })).status).toBe(200);
    expect(await debtOf(b.id)).toMatchObject({ status: "disputed", paid_by: null });
  });
  it("a Pay now bank check open at the moment of the dispute is ended first (cancelled, no try)", async () => {
    const a = await debt();
    fake.state.chargeRequiresAction = true;
    const first = await rider.post(`/rider/card-debts/${a.tripId}/pay`, { paymentMethodId: pm() });
    expect(first.body["reason"]).toBe("payment_action_required");
    const pi = ((first.body["details"] as string[]).find((d) => d.startsWith("paymentIntentId:")) ?? "").split(":")[1]!;
    const res = await dispute(a.tripId, { disputed: true, reason: "support is checking it" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(fake.ops("cancel").map((c) => c["id"])).toContain(pi);
    expect(await debtOf(a.id)).toMatchObject({ status: "disputed", paid_by: null });
    expect(await db().selectFrom("rider_card_debt_tries").select("n").where("debt_id", "=", a.id).execute()).toEqual([]);
  });
  it("disputed false: back to open when tries < maxTries and the card is fine; next_payment when 8 tries are used or the card is stopped; then Movera credit pays", async () => {
    const a = await debt();
    await dispute(a.tripId, { disputed: true, reason: "checking" });
    const back = await dispute(a.tripId, { disputed: false, reason: "checked, the debt stands" });
    expect(back.status).toBe(200);
    expect(await debtOf(a.id)).toMatchObject({ status: "open", disputed_reason: null });
    const b = await debt();
    for (let n = 1; n <= 8; n++) await tryRow(b.id, n);
    await dispute(b.tripId, { disputed: true, reason: "checking" });
    await dispute(b.tripId, { disputed: false, reason: "checked" });
    expect((await debtOf(b.id)).status).toBe("next_payment");
    const c = await debt();
    await tryRow(c.id, 1, { result: "action_required", decline: "authentication_required" });
    await dispute(c.tripId, { disputed: true, reason: "checking" });
    await dispute(c.tripId, { disputed: false, reason: "checked" });
    expect((await debtOf(c.id)).status).toBe("next_payment");
    // Credit waited while the debt was disputed; it pays at the resume.
    const d = await debt(400);
    await dispute(d.tripId, { disputed: true, reason: "checking" });
    await db().insertInto("rider_wallets").values({ rider_id: rider.id, currency: "SEK", balance_minor: 1_000, updated_at: sim.clock.now }).onConflict((oc) => oc.columns(["rider_id", "currency"]).doUpdateSet({ balance_minor: 1_000 })).execute();
    await dispute(d.tripId, { disputed: false, reason: "checked" });
    expect(await debtOf(d.id)).toMatchObject({ status: "paid", paid_by: "credit" });
  });
});

describe("settings: RiderAppConfig.cardDebtRetry (debtWallet.settings)", () => {
  const publish = (value: unknown) => sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, cardDebtRetry: value }));
  const refusedWith = async (value: unknown) => {
    try {
      await publish(value);
      return "accepted";
    } catch (e) {
      return /invalid_card_debt_retry/.test((e as Error).message) ? "invalid_card_debt_retry" : (e as Error).message;
    }
  };
  it("triesPerDay 1-3, maxTries 1-8, enabled boolean: anything else is 400 invalid_card_debt_retry", async () => {
    for (const bad of [{ triesPerDay: 0 }, { triesPerDay: 4 }, { triesPerDay: 1.5 }, { triesPerDay: "2" }, { maxTries: 0 }, { maxTries: 9 }, { maxTries: "8" }, { enabled: "yes" }]) {
      expect(await refusedWith({ enabled: true, triesPerDay: 1, maxTries: 8, ...bad }), JSON.stringify(bad)).toBe("invalid_card_debt_retry");
    }
    expect(await refusedWith({ enabled: false, triesPerDay: 3, maxTries: 1 })).toBe("accepted");
    expect(await refusedWith({ enabled: true, triesPerDay: 1, maxTries: 8 })).toBe("accepted");
  });
  it("missing = the defaults; a driver_app_config never carries it", async () => {
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => Object.fromEntries(Object.entries(doc).filter(([k]) => k !== "cardDebtRetry")) as Json);
    const a = await debt();
    const d = ((await overview())["debts"] as Json[]).find((x) => x["tripId"] === a.tripId)!;
    expect(d["maxTries"]).toBe(8);
    let driverDoc = "accepted";
    try {
      await sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, cardDebtRetry: { enabled: true, triesPerDay: 1, maxTries: 8 } }));
    } catch (e) {
      driverDoc = (e as Error).message;
    }
    expect(driverDoc).toMatch(/invalid_card_debt_retry|invalid_document/);
  });
});

describe("erase (debtWallet.erasure)", () => {
  it("an erase with a card debt that has tries rows works (no FK error); the rows stay with the debt; a DISPUTED debt keeps the Stripe customer like an open one", async () => {
    const { eraseDueAccounts } = await import("../../src/accounts/deletion.js");
    const { eraseStripeCustomers } = await import("../../src/payments/cardErase.js");
    const who = await sim.rider(2);
    const card = `pm_card__${who.id}`;
    expect((await who.post("/rider/cards", { paymentMethodId: card, consent: true })).status).toBe(201);
    const customer = (await db().selectFrom("rider_stripe_customers").select("customer_id").where("rider_id", "=", who.id).executeTakeFirstOrThrow()).customer_id;
    expect((await who.post("/account/deletion", {})).status).toBe(202);
    await db().updateTable("riders").set({ deletion_requested_at: new Date(sim.clock.now.getTime() - 31 * 86_400_000) }).where("rider_id", "=", who.id).execute();
    await db().deleteFrom("config_live").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
    await db().insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 99, document: JSON.stringify({ country: "SE", accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } }), published_at: sim.clock.now, published_by: null }).execute();
    const tripId = await insertTrip(db(), who.id, { status: "completed" });
    const debtId = `cdb_erase228_${who.id}`;
    await db().insertInto("rider_card_debts").values({ debt_id: debtId, rider_id: who.id, trip_id: tripId, currency: "SEK", amount_minor: 500, payment_method_id: card, retries: 0, next_retry_at: null, status: "disputed", created_at: sim.clock.now, paid_at: null }).execute();
    await db().insertInto("rider_card_debt_tries").values({ debt_id: debtId, n: 1, kind: "daily", payment_method_id: card, off_session: true, result: "declined", decline_code: "insufficient_funds", advice_code: null, op_key: `seed:${debtId}:1`, at: sim.clock.now }).execute();
    const erased = await eraseDueAccounts(db(), sim.clock.now);
    expect(erased.erased).toBeGreaterThanOrEqual(1);
    await eraseStripeCustomers(db(), sim.clock.now);
    expect(fake.ops("customer_delete").filter((c) => c["id"] === customer)).toEqual([]);
    expect(await db().selectFrom("rider_card_debt_tries").select("n").where("debt_id", "=", debtId).execute()).toEqual([{ n: 1 }]);
    await db().updateTable("rider_card_debts").set({ status: "waived" }).where("debt_id", "=", debtId).execute();
    await eraseStripeCustomers(db(), sim.clock.now);
    expect(fake.ops("customer_delete").filter((c) => c["id"] === customer)).toHaveLength(1);
  });
});

describe("v0.18.230 written_off (contract.json#debtWallet.erasedRider)", () => {
  it("a written_off debt: dispute on and off both 409 card_debt_not_open, nothing changed, no audit", async () => {
    const a = await debt(700, { status: "next_payment" });
    await db().updateTable("rider_card_debts").set({ status: "written_off" as never, written_off_at: sim.clock.now, written_off_by: "system:erased_rider" } as never).where("debt_id", "=", a.id).execute();
    for (const disputed of [true, false]) {
      const res = await dispute(a.tripId, { disputed, reason: "rider objects to it" });
      expect(res.status).toBe(409);
      expect(res.body["reason"]).toBe("card_debt_not_open");
    }
    expect(await debtOf(a.id)).toMatchObject({ status: "written_off", disputed_reason: null });
    expect(await db().selectFrom("admin_audit").select("action").where("action", "=", "card_debt.dispute").where("target_id", "=", a.tripId).execute()).toEqual([]);
  });
  it("Card money rows carry writtenOffAt / writtenOffBy: set on a written_off row, null on every other status; not counted in the shown balance", async () => {
    const off = await debt(700, { status: "next_payment" });
    const offAt = new Date(sim.clock.now.getTime() - 60_000);
    await db().updateTable("rider_card_debts").set({ status: "written_off" as never, written_off_at: offAt, written_off_by: "system:erased_rider" } as never).where("debt_id", "=", off.id).execute();
    const open = await debt(300);
    const rows = (await overview())["debts"] as Json[];
    expect(rows.find((d) => d["tripId"] === off.tripId)).toMatchObject({ status: "written_off", writtenOffAt: offAt.toISOString(), writtenOffBy: "system:erased_rider", nextRetryAt: null });
    expect(rows.find((d) => d["tripId"] === open.tripId)).toMatchObject({ status: "open", writtenOffAt: null, writtenOffBy: null, shownBalance: sek(-300) });
  });
});
