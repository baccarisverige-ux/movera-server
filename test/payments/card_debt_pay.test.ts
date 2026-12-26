import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { claimOp } from "../../src/payments/cardOps.js";
import { cleanupPayNowIntents, nextRideTakesDebts } from "../../src/payments/cardDebtPay.js";
import { chargeDebtTry, dailyTry } from "../../src/payments/cardDebtRetry.js";
import { cardSweep, customerOf, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * v0.18.228 (contract.json#debtWallet.nextRide / payNow / tries; owner W2; P3 step 5): the next ride paid in the app
 * takes the card debt as its OWN charge; Pay now pays it on-session (3-D Secure); daily, next ride and Pay now share
 * ONE claim per debt (the paid_by lease), so two of them never charge one debt at the same moment. Carry-over a1 (the
 * kind of a try survives a crash) and a2 (the unrecorded pass looks back 35 days, plus anything pending).
 * Fails on server 09a95b0d (no cardDebtPay.ts, no Pay now route).
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let other: Rider;
let driver: Driver;
let owner: Admin;
const H = 3_600_000;
const NEW = { "x-contract-version": "0.18.228" };
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const db = () => sim.database.db;
const pmOf = (who: Rider, n = 1) => `pm_card${n === 1 ? "" : n}__${who.id}`;
const debtOf = (id: string) => db().selectFrom("rider_card_debts").selectAll().where("debt_id", "=", id).executeTakeFirstOrThrow();
const rowsOf = (id: string) => db().selectFrom("rider_card_debt_tries").selectAll().where("debt_id", "=", id).orderBy("n").execute();
const chargesOf = (id: string) => fake.ops("charge").filter((c) => (c["metadata"] as Record<string, string>)["debtId"] === id);
let seq = 0;

async function debt(amount = 700, o: { who?: Rider; ageH?: number; status?: "open" | "next_payment" | "disputed"; retries?: number; pm?: string; paidBy?: string | null; tripId?: string } = {}): Promise<{ id: string; tripId: string }> {
  const who = o.who ?? rider;
  const tripId = o.tripId ?? (await insertTrip(db(), who.id, { status: "completed" }));
  await db().updateTable("trips").set({ zone_id: "Z001", payment_method: "card", card_state: "debt" }).where("trip_id", "=", tripId).execute();
  const id = `cdb_p_${++seq}_${tripId}`;
  await db().insertInto("rider_card_debts").values({ debt_id: id, rider_id: who.id, trip_id: tripId, currency: "SEK", amount_minor: amount, payment_method_id: o.pm ?? pmOf(who), retries: o.retries ?? 0, next_retry_at: null, status: o.status ?? "open", created_at: new Date(sim.clock.now.getTime() - (o.ageH ?? 2) * H), paid_at: null, paid_by: o.paidBy ?? null }).execute();
  return { id, tripId };
}
/** A card ride ended, still held (fare `fare`, hold `hold`), paid with `pm`; the sweep captures it and takes debts. */
async function endedCardRide(fare = 2_000, hold = 2_500, pm = pmOf(rider), who: Rider = rider): Promise<string> {
  const tripId = await insertTrip(db(), who.id, { status: "completed" });
  const pi = (await fake.card.hold({ amountMinor: hold, currency: "SEK", customerId: `cus_${who.id}`, paymentMethodId: pm, metadata: { purpose: "ride_fare", tripId }, idempotencyKey: `t:${tripId}` })).id;
  await db().updateTable("trips").set({ zone_id: "Z001", status: "completed", ended_at: sim.clock.now, payment_method: "card", payment_status: "captured", fare_minor: fare, wallet_applied_minor: 0, payment_method_id: pm, payment_intent_id: pi, hold_amount_minor: hold, hold_expires_at: new Date(sim.clock.now.getTime() + 3 * 86_400_000), card_state: "held" }).where("trip_id", "=", tripId).execute();
  return tripId;
}
const decline = (code: string) => Object.assign(fake.state, { declineCharge: true, chargeDeclineCode: code, chargeAdviceCode: null });
const pay = (tripId: string, body: Json, key?: string, who: Rider = rider) => who.post(`/rider/card-debts/${tripId}/pay`, body, key);
async function savedCard(who: Rider, pm: string) {
  await db().insertInto("rider_cards").values({ payment_method_id: pm, rider_id: who.id, brand: "visa", last4: pm.includes("card2") ? "5555" : "4242", created_at: sim.clock.now, removed_at: null, consent_at: sim.clock.now }).onConflict((oc) => oc.column("payment_method_id").doNothing()).execute();
}
/** Next-ride rows in the tries table (the network guard counts real rows). */
async function rows(debtId: string, count: number, pm: string, hoursAgo: number) {
  for (let i = 0; i < count; i++) {
    const n = (await rowsOf(debtId)).length + 1;
    await db().insertInto("rider_card_debt_tries").values({ debt_id: debtId, n, kind: "next_ride", payment_method_id: pm, off_session: true, result: "declined", decline_code: "insufficient_funds", advice_code: null, op_key: `seed:${debtId}:${n}`, at: new Date(sim.clock.now.getTime() - hoursAgo * H) }).execute();
  }
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  other = await sim.rider(1);
  driver = await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
  for (const who of [rider, other]) {
    await db().updateTable("riders").set({ last_seen_zone_id: "Z001", language: "en" }).where("rider_id", "=", who.id).execute();
    await savedCard(who, pmOf(who));
    await savedCard(who, pmOf(who, 2));
  }
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 }, cardDebtRetry: { enabled: true, triesPerDay: 1, maxTries: 8 } }));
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
  await db().updateTable("trips").set({ card_state: "released" }).where("card_state", "=", "held").execute();
  await db().deleteFrom("card_job_failures").execute();
  await db().deleteFrom("rider_wallets").execute();
});

describe("next ride (debtWallet.nextRide, W2)", () => {
  it("a card ride's capture takes the open + next_payment debts, oldest first, each as its OWN charge with the ride's card; one row each kind next_ride", async () => {
    const a = await debt(700, { ageH: 50 });
    const b = await debt(300, { status: "next_payment", ageH: 10 });
    const ride = await endedCardRide(2_000, 2_500, pmOf(rider, 2));
    await cardSweep(db(), sim.clock.now);
    expect(fake.ops("capture").map((c) => c["amountMinor"])).toEqual([2_000]);
    expect([...chargesOf(a.id), ...chargesOf(b.id)].map((c) => [c["amountMinor"], c["paymentMethodId"]])).toEqual([[700, pmOf(rider, 2)], [300, pmOf(rider, 2)]]);
    expect(chargesOf(a.id)[0]!["idempotencyKey"]).toBe(`card_debt:${a.id}:0`);
    for (const d of [a, b]) {
      expect(await debtOf(d.id)).toMatchObject({ status: "paid", paid_by: "next_ride" });
      expect((await rowsOf(d.id)).map((r) => [r.kind, r.off_session, r.result, r.payment_method_id])).toEqual([["next_ride", true, "paid", pmOf(rider, 2)]]);
    }
    // The ride's own money is unchanged: fare, commission and receipt total do not include the debts.
    const trip = await db().selectFrom("trips").select(["fare_minor", "card_captured_minor"]).where("trip_id", "=", ride).executeTakeFirstOrThrow();
    expect([Number(trip.fare_minor), Number(trip.card_captured_minor)]).toEqual([2_000, 2_000]);
  });
  it("after the 8 tries (next_payment / max_tries) the next ride still tries once (W2); a debt of the same ride is never taken by itself", async () => {
    const a = await debt(700, { status: "next_payment" });
    await db().updateTable("rider_card_debts").set({ stop_reason: "max_tries" }).where("debt_id", "=", a.id).execute();
    await rows(a.id, 8, pmOf(rider), 200);
    decline("insufficient_funds");
    await endedCardRide();
    await cardSweep(db(), sim.clock.now);
    expect(chargesOf(a.id)).toHaveLength(1);
    expect((await rowsOf(a.id)).at(-1)).toMatchObject({ n: 9, kind: "next_ride", result: "declined" });
    // The ride whose own capture fails becomes a debt: that ride's settle never charges that new debt again.
    fake.reset();
    decline("insufficient_funds");
    const self = await endedCardRide(3_000, 1_000);
    await cardSweep(db(), sim.clock.now);
    const own = await db().selectFrom("rider_card_debts").select("debt_id").where("trip_id", "=", self).executeTakeFirstOrThrow();
    expect(chargesOf(own.debt_id)).toEqual([]);
  });
  it("a hard-stopped card is never tried again by the next ride; another card is; an authentication-stopped card is not tried off-session", async () => {
    const a = await debt();
    await db().insertInto("rider_card_debt_tries").values({ debt_id: a.id, n: 1, kind: "daily", payment_method_id: pmOf(rider), off_session: true, result: "declined", decline_code: "stolen_card", advice_code: null, op_key: `seed:${a.id}:1`, at: sim.clock.now }).execute();
    await db().updateTable("rider_card_debts").set({ status: "next_payment", stop_reason: "stolen_card" }).where("debt_id", "=", a.id).execute();
    await endedCardRide(2_000, 2_500, pmOf(rider));
    await cardSweep(db(), sim.clock.now);
    expect(chargesOf(a.id)).toEqual([]);
    await endedCardRide(2_000, 2_500, pmOf(rider, 2));
    await cardSweep(db(), sim.clock.now);
    expect(chargesOf(a.id).map((c) => c["paymentMethodId"])).toEqual([pmOf(rider, 2)]);
    fake.reset();
    const b = await debt();
    await db().insertInto("rider_card_debt_tries").values({ debt_id: b.id, n: 1, kind: "daily", payment_method_id: pmOf(rider), off_session: true, result: "action_required", decline_code: "authentication_required", advice_code: null, op_key: `seed:${b.id}:1`, at: sim.clock.now }).execute();
    await db().updateTable("rider_card_debts").set({ status: "next_payment" }).where("debt_id", "=", b.id).execute();
    await endedCardRide(2_000, 2_500, pmOf(rider));
    await cardSweep(db(), sim.clock.now);
    expect(chargesOf(b.id)).toEqual([]);
  });
  it("network guard with real rows: 14 off-session tries of that card in 30 days -> the ride takes nothing; Pay now still works", async () => {
    const a = await debt(700, { status: "next_payment" });
    await rows(a.id, 14, pmOf(rider), 100);
    await endedCardRide();
    await cardSweep(db(), sim.clock.now);
    expect(chargesOf(a.id)).toEqual([]);
    expect(await rowsOf(a.id)).toHaveLength(14);
    const res = await pay(a.tripId, { paymentMethodId: pmOf(rider) });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await debtOf(a.id)).toMatchObject({ status: "paid", paid_by: "pay_now" });
  });
  it("a disputed debt is not taken; a pay-in-car or wallet ride takes nothing (Q15)", async () => {
    const a = await debt(700, { status: "disputed" });
    await endedCardRide();
    await cardSweep(db(), sim.clock.now);
    expect(chargesOf(a.id)).toEqual([]);
    const b = await debt();
    const trip = { trip_id: "trp_cash", rider_id: rider.id, currency: "SEK", payment_method_id: null, payment_method: "cash" };
    expect(await nextRideTakesDebts(db(), fake.card, trip as never, sim.clock.now)).toBe(0);
    expect(await nextRideTakesDebts(db(), fake.card, { ...trip, payment_method: "wallet" } as never, sim.clock.now)).toBe(0);
    expect(chargesOf(b.id)).toEqual([]);
  });
});

describe("one claim per debt across daily, next ride and Pay now", () => {
  it("daily and next ride at the same moment: one charge, one row", async () => {
    const a = await debt(700, { ageH: 30 });
    const d = await debtOf(a.id);
    decline("insufficient_funds");
    await Promise.all([dailyTry(db(), fake.card, d as never, sim.clock.now).catch(() => false), nextRideTakesDebts(db(), fake.card, { trip_id: "trp_other", rider_id: rider.id, currency: "SEK", payment_method_id: pmOf(rider, 2), payment_method: "card" } as never, sim.clock.now)]);
    expect(chargesOf(a.id)).toHaveLength(1);
    expect(await rowsOf(a.id)).toHaveLength(1);
  });
  it("two rides settled at once: the debt is charged once", async () => {
    const a = await debt(700, { status: "next_payment" });
    await endedCardRide();
    await endedCardRide();
    await Promise.all([cardSweep(db(), sim.clock.now), cardSweep(db(), sim.clock.now)]);
    expect(chargesOf(a.id)).toHaveLength(1);
    expect(await debtOf(a.id)).toMatchObject({ status: "paid" });
  });
  it("next ride and Pay now at once: one charge; the loser answers 409 card_job_running or 200 with the debt already paid", async () => {
    const a = await debt(700, { status: "next_payment" });
    const [res] = await Promise.all([pay(a.tripId, { paymentMethodId: pmOf(rider, 2) }), nextRideTakesDebts(db(), fake.card, { trip_id: "trp_x2", rider_id: rider.id, currency: "SEK", payment_method_id: pmOf(rider), payment_method: "card" } as never, sim.clock.now)]);
    expect(chargesOf(a.id)).toHaveLength(1);
    expect([200, 409]).toContain(res.status);
    if (res.status === 409) expect(res.body["reason"]).toBe("card_job_running");
    expect(await debtOf(a.id)).toMatchObject({ status: "paid" });
  });
  it("a live claim of the old model (claim:<trip>:<until>:<trip>) blocks; its pending old key card_debt:<id>:next:<trip> is finished under that key and recorded once", async () => {
    const a = await debt(700, { status: "next_payment", paidBy: `claim:trp_old:${sim.clock.now.getTime() - H}:trp_old` });
    const customerId = await customerOf(db(), fake.card, rider.id, sim.clock.now);
    const key = `card_debt:${a.id}:next:trp_old`;
    await claimOp(db(), { key, kind: "charge", ref: a.id, payload: { amountMinor: 700, currency: "SEK", customerId, paymentMethodId: pmOf(rider), metadata: { purpose: "ride_debt", debtId: a.id, tripId: "trp_old" } } }, new Date(sim.clock.now.getTime() - 2 * H));
    await cardSweep(db(), sim.clock.now);
    await cardSweep(db(), sim.clock.now);
    expect(chargesOf(a.id).map((c) => c["idempotencyKey"])).toEqual([key]);
    expect((await rowsOf(a.id)).map((r) => [r.kind, r.op_key])).toEqual([["next_ride", key]]);
    expect(await debtOf(a.id)).toMatchObject({ status: "paid" });
  });
});

describe("carry-over a1 / a2", () => {
  it("a1: a next-ride try left in the outbox by a crash is recorded as next_ride (its kind and card kept)", async () => {
    const a = await debt(700, { status: "next_payment" });
    const d = await debtOf(a.id);
    await chargeDebtTry(db(), fake.card, d as never, sim.clock.now, { kind: "next_ride", paymentMethodId: pmOf(rider, 2) });
    expect(await rowsOf(a.id)).toEqual([]);
    await cardSweep(db(), sim.clock.now);
    expect((await rowsOf(a.id)).map((r) => [r.kind, r.off_session, r.payment_method_id])).toEqual([["next_ride", true, pmOf(rider, 2)]]);
  });
  it("a2: a declined unrecorded op older than 35 days is not read again; a pending one of any age is finished", async () => {
    const a = await debt(700, { status: "next_payment", ageH: 40 * 24 });
    const customerId = await customerOf(db(), fake.card, rider.id, sim.clock.now);
    const old = new Date(sim.clock.now.getTime() - 36 * 24 * H);
    await claimOp(db(), { key: `card_debt:${a.id}:0`, kind: "charge", ref: a.id, payload: { amountMinor: 700, currency: "SEK", customerId, paymentMethodId: pmOf(rider), metadata: { purpose: "ride_debt", debtId: a.id }, kind: "daily", offSession: true } }, old);
    await cardSweep(db(), sim.clock.now);
    expect(chargesOf(a.id)).toHaveLength(1);
    expect((await rowsOf(a.id)).map((r) => r.kind)).toEqual(["daily"]);
  });
});

describe("Pay now (POST /rider/card-debts/{tripId}/pay)", () => {
  it("pays the full amount on-session with a saved card: 200 CardDebt paid, row kind pay_now off_session false, notice paid; allowed after the 8 and with the switch off", async () => {
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, cardDebtRetry: { enabled: false, triesPerDay: 1, maxTries: 8 } }));
    const a = await debt(700, { status: "next_payment" });
    await rows(a.id, 8, pmOf(rider), 300);
    const res = await pay(a.tripId, { paymentMethodId: pmOf(rider, 2) });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ tripId: a.tripId, status: "paid", amount: sek(700) });
    expect(chargesOf(a.id)).toEqual([expect.objectContaining({ amountMinor: 700, paymentMethodId: pmOf(rider, 2), offSession: false })]);
    expect((await rowsOf(a.id)).at(-1)).toMatchObject({ n: 9, kind: "pay_now", off_session: false, result: "paid" });
    expect(await debtOf(a.id)).toMatchObject({ status: "paid", paid_by: "pay_now" });
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, cardDebtRetry: { enabled: true, triesPerDay: 1, maxTries: 8 } }));
  });
  it("the same Idempotency-Key again: the same answer, no second charge", async () => {
    const a = await debt();
    const key = `pay-now-key-${++seq}-abcdefgh`;
    expect((await pay(a.tripId, { paymentMethodId: pmOf(rider) }, key)).status).toBe(200);
    expect((await pay(a.tripId, { paymentMethodId: pmOf(rider) }, key)).status).toBe(200);
    expect(chargesOf(a.id)).toHaveLength(1);
  });
  it("declined: 402 payment_declined, counted as a try (pay_now, declined)", async () => {
    const a = await debt();
    decline("insufficient_funds");
    const res = await pay(a.tripId, { paymentMethodId: pmOf(rider) });
    expect([res.status, res.body["reason"]]).toEqual([402, "payment_declined"]);
    expect((await rowsOf(a.id)).map((r) => [r.kind, r.result])).toEqual([["pay_now", "declined"]]);
    expect(await debtOf(a.id)).toMatchObject({ status: "open" });
  });
  it("3-D Secure: 402 payment_action_required (paymentIntentId), NOT a try; the client secret is served; the second call adopts the succeeded intent: paid", async () => {
    const a = await debt();
    fake.state.chargeRequiresAction = true;
    const first = await pay(a.tripId, { paymentMethodId: pmOf(rider) });
    expect([first.status, first.body["reason"]]).toEqual([402, "payment_action_required"]);
    const pi = ((first.body["details"] as string[]).find((d) => d.startsWith("paymentIntentId:")) ?? "").split(":")[1]!;
    expect(await rowsOf(a.id)).toEqual([]);
    const secret = await rider.get(`/rider/cards/intents/${pi}`);
    expect(secret.status).toBe(200);
    fake.finishCharge3ds(pi);
    const second = await pay(a.tripId, { paymentMethodId: pmOf(rider), paymentIntentId: pi });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(await debtOf(a.id)).toMatchObject({ status: "paid", paid_by: "pay_now", paid_intent_id: pi });
    expect((await rowsOf(a.id)).map((r) => [r.kind, r.result, r.off_session])).toEqual([["pay_now", "paid", false]]);
  });
  it("Fable step-8 G1: the 3-D Secure answer carries the PUBLIC key (pk_test_ / pk_live_), never a secret key", async () => {
    const a = await debt();
    fake.state.chargeRequiresAction = true;
    const first = await pay(a.tripId, { paymentMethodId: pmOf(rider) });
    const pi = ((first.body["details"] as string[]).find((d) => d.startsWith("paymentIntentId:")) ?? "").split(":")[1]!;
    const secret = await rider.get(`/rider/cards/intents/${pi}`);
    expect(secret.status).toBe(200);
    expect(secret.body).toMatchObject({ paymentIntentId: pi, status: "requires_action", publishableKey: "pk_test_fake" });
    expect(JSON.stringify(secret.body)).not.toMatch(/"(sk|rk)_/);
    // A server set up with a secret key in the publishable slot never sends it: the key is left out.
    const api = fake.api as { publishableKey: string };
    const before = api.publishableKey;
    try {
      for (const wrong of ["sk_live_abc", "rk_live_abc", "sk_test_abc", ""]) {
        api.publishableKey = wrong;
        const again = await rider.get(`/rider/cards/intents/${pi}`);
        expect(again.status).toBe(200);
        expect(again.body["publishableKey"], wrong).toBeUndefined();
        expect(JSON.stringify(again.body)).not.toMatch(/(sk|rk)_(live|test)/);
      }
    } finally {
      api.publishableKey = before;
    }
    // Leave nothing open for the next cases: the bank check is finished and the debt paid.
    fake.state.chargeRequiresAction = false;
    fake.finishCharge3ds(pi);
    expect((await pay(a.tripId, { paymentMethodId: pmOf(rider), paymentIntentId: pi })).status).toBe(200);
  });
  it("3-D Secure adoption is refused for another rider's intent, another debt's, or one not succeeded", async () => {
    const a = await debt();
    const b = await debt(500);
    fake.state.chargeRequiresAction = true;
    const first = await pay(a.tripId, { paymentMethodId: pmOf(rider) });
    const pi = ((first.body["details"] as string[]).find((d) => d.startsWith("paymentIntentId:")) ?? "").split(":")[1]!;
    expect((await pay(a.tripId, { paymentMethodId: pmOf(rider), paymentIntentId: pi })).body["reason"]).toBe("payment_declined"); // not finished yet
    fake.finishCharge3ds(pi);
    expect((await pay(b.tripId, { paymentMethodId: pmOf(rider), paymentIntentId: pi })).body["reason"]).toBe("payment_declined"); // another debt
    const o = await debt(700, { who: other });
    expect((await pay(o.tripId, { paymentMethodId: pmOf(other), paymentIntentId: pi }, undefined, other)).body["reason"]).toBe("payment_declined"); // another rider
    expect(await debtOf(b.id)).toMatchObject({ status: "open" });
  });
  it("a refund lowers the debt while the 3-D Secure check is open: what was charged above it goes back to the card", async () => {
    const a = await debt(700);
    fake.state.chargeRequiresAction = true;
    const first = await pay(a.tripId, { paymentMethodId: pmOf(rider) });
    const pi = ((first.body["details"] as string[]).find((d) => d.startsWith("paymentIntentId:")) ?? "").split(":")[1]!;
    await db().updateTable("rider_card_debts").set({ amount_minor: 400 }).where("debt_id", "=", a.id).execute();
    fake.finishCharge3ds(pi);
    expect((await pay(a.tripId, { paymentMethodId: pmOf(rider), paymentIntentId: pi })).status).toBe(200);
    expect(await db().selectFrom("card_ops").select("payload").where("kind", "=", "refund").where("ref_id", "=", a.tripId).execute()).toEqual([expect.objectContaining({ payload: expect.objectContaining({ amountMinor: 300 }) })]);
  });
  it("an unfinished 3-D Secure intent is cancelled after its lease, is never a try, and frees the debt for the daily try", async () => {
    const a = await debt(700, { ageH: 30 });
    fake.state.chargeRequiresAction = true;
    const first = await pay(a.tripId, { paymentMethodId: pmOf(rider) });
    const pi = ((first.body["details"] as string[]).find((d) => d.startsWith("paymentIntentId:")) ?? "").split(":")[1]!;
    fake.state.chargeRequiresAction = false;
    await cardSweep(db(), sim.clock.now);
    expect(chargesOf(a.id)).toHaveLength(1); // the claim holds the debt: no daily try beside the open check
    const later = new Date(sim.clock.now.getTime() + 31 * 60_000);
    expect(await cleanupPayNowIntents(db(), fake.card, later)).toBe(1);
    expect(fake.ops("cancel").map((c) => c["id"])).toContain(pi);
    expect(await rowsOf(a.id)).toEqual([]);
    await cardSweep(db(), later);
    expect(chargesOf(a.id)).toHaveLength(2);
    expect((await rowsOf(a.id)).map((r) => r.kind)).toEqual(["daily"]);
  });
  it("errors: another rider's trip and a trip without a debt are 404 card_debt_not_found; paid 409 card_debt_not_open; disputed 409 card_debt_disputed; a hard-stopped card 409 card_debt_card_stopped; a card not hers 400 card_not_found", async () => {
    const o = await debt(700, { who: other });
    expect([(await pay(o.tripId, { paymentMethodId: pmOf(rider) })).status, (await pay(o.tripId, { paymentMethodId: pmOf(rider) })).body["reason"]]).toEqual([404, "card_debt_not_found"]);
    const none = await insertTrip(db(), rider.id, { status: "completed" });
    expect((await pay(none, { paymentMethodId: pmOf(rider) })).body["reason"]).toBe("card_debt_not_found");
    const p = await debt();
    await db().updateTable("rider_card_debts").set({ status: "paid" }).where("debt_id", "=", p.id).execute();
    expect((await pay(p.tripId, { paymentMethodId: pmOf(rider) })).body["reason"]).toBe("card_debt_not_open");
    const d = await debt(700, { status: "disputed" });
    expect((await pay(d.tripId, { paymentMethodId: pmOf(rider) })).body["reason"]).toBe("card_debt_disputed");
    const s = await debt();
    await db().insertInto("rider_card_debt_tries").values({ debt_id: s.id, n: 1, kind: "daily", payment_method_id: pmOf(rider), off_session: true, result: "declined", decline_code: "lost_card", advice_code: null, op_key: `seed:${s.id}:1`, at: sim.clock.now }).execute();
    expect((await pay(s.tripId, { paymentMethodId: pmOf(rider) })).body["reason"]).toBe("card_debt_card_stopped");
    expect((await pay(s.tripId, { paymentMethodId: pmOf(other) })).body["reason"]).toBe("card_not_found");
    expect(chargesOf(s.id)).toEqual([]);
  });
  it("an authentication-stopped card may Pay now (on-session)", async () => {
    const a = await debt();
    await db().insertInto("rider_card_debt_tries").values({ debt_id: a.id, n: 1, kind: "daily", payment_method_id: pmOf(rider), off_session: true, result: "action_required", decline_code: "authentication_required", advice_code: null, op_key: `seed:${a.id}:1`, at: sim.clock.now }).execute();
    expect((await pay(a.tripId, { paymentMethodId: pmOf(rider) })).status).toBe(200);
  });
});

describe("GET /rider/card-debts (debtWallet.cardDebts)", () => {
  it("0.18.228: the CardDebt view (disputed listed, tries, last4); an older app keeps today's fields and statuses", async () => {
    const a = await debt(700);
    await debt(300, { status: "disputed" });
    const fresh = (await sim.request("GET", "/rider/card-debts", rider.token, undefined, { headers: NEW })).body["debts"] as Json[];
    expect(fresh.map((d) => d["status"]).sort()).toEqual(["disputed", "open"]);
    expect(fresh.find((d) => d["tripId"] === a.tripId)).toMatchObject({ tries: 0, maxTries: 8, paymentMethodLast4: "4242" });
    const old = (await rider.get("/rider/card-debts")).body["debts"] as Json[];
    expect(old.map((d) => Object.keys(d).sort())).toEqual([["amount", "createdAt", "nextRetryAt", "status", "tripId"]]);
  });
});

describe("Q15 again: the driver never sees a debt taken with a card ride", () => {
  it("the ride that takes a debt: every trip column but the card capture is unchanged (fare, earnings, commission, cash, receipt money)", async () => {
    const a = await debt(700, { status: "next_payment" });
    const ride = await endedCardRide();
    const before = await db().selectFrom("trips").selectAll().where("trip_id", "=", ride).executeTakeFirstOrThrow();
    await cardSweep(db(), sim.clock.now);
    expect(chargesOf(a.id)).toHaveLength(1);
    const after = await db().selectFrom("trips").selectAll().where("trip_id", "=", ride).executeTakeFirstOrThrow();
    const strip = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).filter(([k]) => !["card_state", "card_captured_minor", "card_available_on", "payment_status", "updated_at", "version"].includes(k)));
    expect(strip(after)).toEqual(strip(before));
    expect([Number(after.fare_minor), Number(after.card_captured_minor), Number(after.cash_collected_minor ?? 0)]).toEqual([2_000, 2_000, 0]);
    expect(driver).toBeTruthy();
  });
});

describe("Fable step-5 fixes (Pay now)", () => {
  const piOf = (res: { body: Json }) => (((res.body["details"] as string[] | undefined) ?? []).find((d) => d.startsWith("paymentIntentId:")) ?? "").split(":")[1]!;

  it("FIX 1: an unattached Apple / Google Pay method -> 200; another customer's method -> 400; a removed saved card -> 400; a method that does not exist -> 400", async () => {
    const a = await debt();
    expect((await pay(a.tripId, { paymentMethodId: `pm_unattached_${seq}` })).status).toBe(200);
    const b = await debt();
    expect((await pay(b.tripId, { paymentMethodId: `pm_card__${other.id}` })).body["reason"]).toBe("card_not_found");
    const removed = `pm_card3__${rider.id}`;
    await db().insertInto("rider_cards").values({ payment_method_id: removed, rider_id: rider.id, brand: "visa", last4: "1111", created_at: sim.clock.now, removed_at: sim.clock.now, consent_at: sim.clock.now }).execute();
    expect((await pay(b.tripId, { paymentMethodId: removed })).body["reason"]).toBe("card_not_found");
    expect((await pay(b.tripId, { paymentMethodId: "pm_missing_1" })).body["reason"]).toBe("card_not_found");
    expect(chargesOf(b.id)).toEqual([]);
  });

  it("FIX 2: a cancel that fails keeps the op and the claim; the next run cancels and only then frees the debt", async () => {
    const a = await debt(700, { ageH: 30 });
    fake.state.chargeRequiresAction = true;
    const pi = piOf(await pay(a.tripId, { paymentMethodId: pmOf(rider) }));
    fake.state.chargeRequiresAction = false;
    fake.state.cancelOutages = 1;
    const later = new Date(sim.clock.now.getTime() + 31 * 60_000);
    expect(await cleanupPayNowIntents(db(), fake.card, later)).toBe(0);
    expect((await db().selectFrom("card_ops").select("status").where("stripe_id", "=", pi).executeTakeFirstOrThrow()).status).toBe("pending");
    expect((await debtOf(a.id)).paid_by).toContain(":pay:");
    await db().deleteFrom("card_job_failures").execute();
    expect(await cleanupPayNowIntents(db(), fake.card, new Date(later.getTime() + 60_000))).toBe(1);
    expect((await debtOf(a.id)).paid_by).toBeNull();
  });
  it("FIX 2: a late second call whose intent succeeded after the op was closed as abandoned is recorded as paid (never 402 with the money taken)", async () => {
    const a = await debt();
    fake.state.chargeRequiresAction = true;
    const pi = piOf(await pay(a.tripId, { paymentMethodId: pmOf(rider) }));
    // The cleanup cancelled nothing at Stripe this time (the rider confirmed at the same moment): the intent succeeded.
    await db().updateTable("card_ops").set({ status: "declined", result: JSON.stringify({ abandoned: true }) }).where("stripe_id", "=", pi).execute();
    await db().updateTable("rider_card_debts").set({ paid_by: null }).where("debt_id", "=", a.id).execute();
    fake.finishCharge3ds(pi);
    const res = await pay(a.tripId, { paymentMethodId: pmOf(rider), paymentIntentId: pi });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await debtOf(a.id)).toMatchObject({ status: "paid", paid_intent_id: pi });
    expect((await rowsOf(a.id)).map((r) => [r.kind, r.result])).toEqual([["pay_now", "paid"]]);
  });

  it("FIX 3: 3-D Secure abandoned on card A, Pay now with card B at once -> 200, card A's intent cancelled, one succeeded charge", async () => {
    const a = await debt();
    fake.state.chargeRequiresAction = true;
    const piA = piOf(await pay(a.tripId, { paymentMethodId: pmOf(rider) }));
    fake.state.chargeRequiresAction = false;
    const res = await pay(a.tripId, { paymentMethodId: pmOf(rider, 2) });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(fake.ops("cancel").map((c) => c["id"])).toContain(piA);
    expect(fake.holds.find((h) => h.id === piA)!.status).toBe("canceled");
    expect(await debtOf(a.id)).toMatchObject({ status: "paid" });
    expect((await rowsOf(a.id)).map((r) => [r.kind, r.result, r.payment_method_id])).toEqual([["pay_now", "paid", pmOf(rider, 2)]]);
  });
  it("FIX 3: the old intent succeeded meanwhile -> 200 from it, no second charge", async () => {
    const a = await debt();
    fake.state.chargeRequiresAction = true;
    const piA = piOf(await pay(a.tripId, { paymentMethodId: pmOf(rider) }));
    fake.finishCharge3ds(piA);
    fake.state.chargeRequiresAction = false;
    const before = chargesOf(a.id).length;
    const res = await pay(a.tripId, { paymentMethodId: pmOf(rider, 2) });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(chargesOf(a.id).length).toBe(before);
    expect(await debtOf(a.id)).toMatchObject({ status: "paid", paid_intent_id: piA });
  });
  it("FIX 3: a daily / next-ride claim still answers 409 card_job_running", async () => {
    const a = await debt();
    await db().updateTable("rider_card_debts").set({ paid_by: `claim:daily:${sim.clock.now.getTime() + H}:card_debt:${a.id}:0` }).where("debt_id", "=", a.id).execute();
    expect((await pay(a.tripId, { paymentMethodId: pmOf(rider) })).body["reason"]).toBe("card_job_running");
  });

  it("FIX 4: 5 declined Pay now tries in 24 h -> the 6th is 429 card_debt_too_many_tries with no Stripe call; after 24 h allowed; daily / next ride not affected", async () => {
    // The declined Pay now tries of the tests above (same rider) are moved out of the 24 h window.
    const back = (ms: number) => db().updateTable("rider_card_debt_tries").set({ at: sql`at - ${`${ms / 1000} seconds`}::interval` }).where("kind", "=", "pay_now").execute();
    await back(25 * 3_600_000);
    const a = await debt(700, { ageH: 30 });
    decline("insufficient_funds");
    for (let i = 0; i < 5; i++) expect((await pay(a.tripId, { paymentMethodId: pmOf(rider) })).body["reason"]).toBe("payment_declined");
    const calls = fake.ops("charge").length;
    const sixth = await pay(a.tripId, { paymentMethodId: pmOf(rider, 2) });
    expect([sixth.status, sixth.body["code"], sixth.body["reason"]]).toEqual([429, "rate_limited", "card_debt_too_many_tries"]);
    expect(fake.ops("charge").length).toBe(calls);
    expect(await rowsOf(a.id)).toHaveLength(5);
    // 24 h later (a Pay now try is a try: the daily one is due 24 h after it): the daily try is not limited by the
    // Pay now count, and Pay now works again.
    await back(24 * 3_600_000 + 60_000);
    await db().updateTable("rider_card_debts").set({ last_try_at: new Date(sim.clock.now.getTime() - 24 * 3_600_000 - 60_000) }).where("debt_id", "=", a.id).execute();
    await cardSweep(db(), sim.clock.now);
    expect(fake.ops("charge").length).toBe(calls + 1);
    expect((await rowsOf(a.id)).at(-1)).toMatchObject({ kind: "daily" });
    fake.state.declineCharge = false;
    expect((await pay(a.tripId, { paymentMethodId: pmOf(rider, 2) })).status).toBe(200);
  });
});
