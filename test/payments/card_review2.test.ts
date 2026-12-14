import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { refuseLiveKeysOutsideProduction, stripeKeyStatus } from "../../src/payments/stripe.js";
import { PLACES, Sim, type Admin, type Driver, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * Fable 2 word-by-word payment review (2026-12-14): one proof per finding. Each test fails on the card branch head
 * 88208546 and passes with the fixes.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const sweep = (at?: Date) => cardSweep(sim.database.db, at ?? sim.clock.now);
const tripRow = (tripId: string) => sim.database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();

/** A cash booking turned into an ended card ride whose main hold is `hold` (pi in the fake), fare `fare`. */
async function endedCardTrip(fare: number, hold: number, extra?: number): Promise<{ tripId: string; pi: string; extraPi?: string }> {
  const db = sim.database.db;
  const tripId = (await rider.book()).tripId;
  const pi = (await fake.card.hold({ amountMinor: hold, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: `pm_card__${rider.id}`, metadata: { purpose: "ride_fare", tripId }, idempotencyKey: `t:${tripId}` })).id;
  await db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_method: "card", payment_status: "captured", fare_minor: fare, wallet_applied_minor: 0, payment_method_id: `pm_card__${rider.id}`, payment_intent_id: pi, hold_amount_minor: hold, hold_expires_at: new Date(sim.clock.now.getTime() + 3 * 86_400_000), card_state: "held" }).where("trip_id", "=", tripId).execute();
  let extraPi: string | undefined;
  if (extra) {
    extraPi = (await fake.card.hold({ amountMinor: extra, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: `pm_card__${rider.id}`, metadata: { purpose: "ride_fare_extra", tripId }, idempotencyKey: `x:${tripId}` })).id;
    await db.insertInto("trip_card_holds").values({ payment_intent_id: extraPi, trip_id: tripId, change_id: "chg_1", amount_minor: extra, hold_expires_at: new Date(sim.clock.now.getTime() + 3 * 86_400_000), status: "held", created_at: sim.clock.now }).execute();
  }
  fake.reset();
  return { tripId, pi, ...(extraPi ? { extraPi } : {}) };
}
async function refund(tripId: string, amountMinor: number) {
  const version = (await owner.trip(tripId))["version"];
  const res = await owner.post(`/admin/trips/${tripId}/refund`, { amount: sek(amountMinor), reason: "test refund", expectedVersion: version });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
}
const hook = (body: object) => {
  const { raw, header } = fake.signed(body, sim.clock.now);
  return sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe", headers: { "content-type": "application/json", "stripe-signature": header }, payload: raw });
};

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await sim.database.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  await sim.database.db.updateTable("trips").set({ card_state: "released" }).where("card_state", "=", "held").execute();
  await sim.database.db.deleteFrom("card_job_failures").execute();
});

describe("B1 an added stop is never charged twice when the settle step runs again", () => {
  it("due 200 (hold 100 + extra hold 60 + 40 off-session): the off-session charge fails once, the rerun pays 200, never 260", async () => {
    const { tripId } = await endedCardTrip(200, 100, 60);
    fake.state.chargeOutages = 1;
    await sweep();
    expect((await tripRow(tripId)).card_state).toBe("held"); // the run failed on the off-session charge
    await sweep(new Date(sim.clock.now.getTime() + 10 * 60_000)); // after the back-off
    expect(fake.totalPaid()).toBe(200);
    expect(await tripRow(tripId)).toMatchObject({ card_state: "captured", card_captured_minor: "200" });
    // One key per amount; the planned amount is stored with it.
    const charge = await sim.database.db.selectFrom("card_ops").select(["op_key", "payload", "status"]).where("ref_id", "=", tripId).where("kind", "=", "charge").execute();
    expect(charge).toEqual([{ op_key: `ride_extra:${tripId}:40`, payload: expect.objectContaining({ amountMinor: 40 }), status: "done" }]);
  });
});

describe("M1 refunds", () => {
  it("two refunds never give the card back more than it paid (card 150 of a 200 fare, wallet 50)", async () => {
    const { tripId } = await endedCardTrip(200, 300);
    await sim.database.db.updateTable("trips").set({ wallet_applied_minor: 50 }).where("trip_id", "=", tripId).execute();
    await sweep();
    expect(fake.totalPaid()).toBe(150);
    await refund(tripId, 120);
    await refund(tripId, 80);
    await sweep();
    expect(fake.refunds.reduce((a, r) => a + (r.amountMinor ?? 0), 0)).toBe(150);
  });
  it("a refund is spread over the main capture, the extra hold and the off-session charge", async () => {
    const { tripId, pi, extraPi } = await endedCardTrip(200, 100, 60);
    await sweep();
    const chargePi = (await sim.database.db.selectFrom("card_ops").select("stripe_id").where("op_key", "=", `ride_extra:${tripId}:40`).executeTakeFirstOrThrow()).stripe_id;
    await refund(tripId, 200);
    await sweep();
    const by = Object.fromEntries(fake.refunds.map((r) => [r.paymentIntentId, r.amountMinor]));
    expect(by).toEqual({ [pi]: 100, [extraPi!]: 60, [chargePi!]: 40 });
  });
  it("a refund while the card is still held: the end captures less (fare 200, refund 50 → 150 captured, no Stripe refund)", async () => {
    const { tripId } = await endedCardTrip(200, 300);
    await refund(tripId, 50);
    await sweep();
    expect(fake.totalPaid()).toBe(150);
    expect(fake.refunds).toEqual([]);
    expect((await tripRow(tripId)).card_state).toBe("captured");
  });
  it("a refund stops the card debt: the debt is waived and never charged again", async () => {
    const { tripId } = await endedCardTrip(200, 150);
    fake.state.declineCharge = true;
    await sweep();
    const debt = await sim.database.db.selectFrom("rider_card_debts").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect(debt).toMatchObject({ amount_minor: "50", status: "open" });
    await refund(tripId, 50);
    fake.state.declineCharge = false;
    fake.reset();
    await sweep(new Date(sim.clock.now.getTime() + 2 * 3_600_000));
    expect(fake.ops("charge")).toEqual([]);
    expect(fake.refunds).toEqual([]);
    expect((await sim.database.db.selectFrom("rider_card_debts").select("status").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).status).toBe("waived");
  });
  it("Stripe off: the card refund is queued (never recorded as sent) and sent once Stripe is back", async () => {
    const { tripId } = await endedCardTrip(200, 300);
    await sweep();
    setCardStripe(null);
    await refund(tripId, 70);
    expect(await sim.database.db.selectFrom("card_ops").select(["status", "payload"]).where("kind", "=", "refund").where("ref_id", "=", tripId).execute()).toEqual([{ status: "pending", payload: expect.objectContaining({ amountMinor: 70 }) }]);
    setCardStripe(fake.api);
    await sweep();
    expect(fake.refunds).toEqual([expect.objectContaining({ amountMinor: 70 })]);
    expect((await sim.database.db.selectFrom("card_ops").select("status").where("kind", "=", "refund").where("ref_id", "=", tripId).executeTakeFirstOrThrow()).status).toBe("done");
  });
});

describe("N1 N2 M6 disputes", () => {
  async function disputedTrip(): Promise<{ tripId: string; pi: string; payoutId: string }> {
    const db = sim.database.db;
    const { tripId, pi } = await endedCardTrip(30000, 36000);
    await db.updateTable("trips").set({ driver_id: driver.id, driver_earnings_minor: 24000, card_state: "captured", card_captured_minor: 30000 }).where("trip_id", "=", tripId).execute();
    const payoutId = `po_${tripId}`;
    await db.insertInto("payouts").values({ payout_id: payoutId, driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: 24000, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "paid", period_start: new Date("2026-10-12T00:00:00Z"), period_end: new Date("2026-10-13T00:00:00Z"), created_at: sim.clock.now } as never).execute();
    await db.insertInto("card_transfer_items").values({ payout_id: payoutId, trip_id: tripId, driver_id: driver.id, currency: "SEK", amount_minor: 24000, held: true, hold_reason: "dispute", created_at: sim.clock.now }).execute();
    return { tripId, pi, payoutId };
  }
  const item = (payoutId: string, tripId: string) => sim.database.db.selectFrom("card_transfer_items").select(["forfeited_minor", "outcome"]).where("payout_id", "=", payoutId).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  it("N1: a second charge.dispute.closed of the same dispute changes nothing (the 24 kr kept stays kept)", async () => {
    const { tripId, pi, payoutId } = await disputedTrip();
    const d = { id: `dp_n1_${tripId}`, amount: 3000, currency: "sek", reason: "fraudulent", payment_intent: pi, status: "lost" };
    expect((await hook({ id: `evt_n1a_${tripId}`, type: "charge.dispute.closed", data: { object: d } })).statusCode).toBe(200);
    expect(await item(payoutId, tripId)).toEqual({ forfeited_minor: "2400", outcome: null });
    expect((await hook({ id: `evt_n1b_${tripId}`, type: "charge.dispute.closed", data: { object: d } })).statusCode).toBe(200);
    expect(await item(payoutId, tripId)).toEqual({ forfeited_minor: "2400", outcome: null });
  });
  it("N2: two lost disputes of one trip add up (2400 + 2400), and the kept part can never pass the share (CHECK)", async () => {
    const { tripId, pi, payoutId } = await disputedTrip();
    for (const n of [1, 2]) {
      const d = { id: `dp_n2_${n}_${tripId}`, amount: 3000, currency: "sek", reason: "fraudulent", payment_intent: pi, status: "lost" };
      expect((await hook({ id: `evt_n2_${n}_${tripId}`, type: "charge.dispute.closed", data: { object: d } })).statusCode).toBe(200);
    }
    expect((await item(payoutId, tripId)).forfeited_minor).toBe("4800");
    await expect(sim.database.db.updateTable("card_transfer_items").set({ forfeited_minor: 24001 }).where("payout_id", "=", payoutId).where("trip_id", "=", tripId).execute()).rejects.toThrow(/card_transfer_items_forfeit_range/);
  });
  it("M6: a dispute and a failed refund on an EXTRA hold / an off-session charge are matched to the trip", async () => {
    const { tripId, extraPi } = await endedCardTrip(200, 100, 60);
    await sweep();
    const chargePi = (await sim.database.db.selectFrom("card_ops").select("stripe_id").where("op_key", "=", `ride_extra:${tripId}:40`).executeTakeFirstOrThrow()).stripe_id!;
    expect((await hook({ id: `evt_m6_${tripId}`, type: "charge.dispute.created", data: { object: { id: `dp_m6_${tripId}`, amount: 60, currency: "sek", reason: "fraudulent", payment_intent: extraPi, status: "needs_response" } } })).statusCode).toBe(200);
    expect((await sim.database.db.selectFrom("card_disputes").select("trip_id").where("dispute_id", "=", `dp_m6_${tripId}`).executeTakeFirstOrThrow()).trip_id).toBe(tripId);
    expect((await hook({ id: `evt_m6r_${tripId}`, type: "refund.failed", data: { object: { id: `re_m6_${tripId}`, payment_intent: chargePi, failure_reason: "expired_or_canceled_card" } } })).statusCode).toBe(200);
    expect((await sim.database.db.selectFrom("card_alerts").select("trip_id").where("alert_key", "=", `refund_failed:re_m6_${tripId}`).executeTakeFirstOrThrow()).trip_id).toBe(tripId);
  });
});

describe("M9 restricted keys and live keys", () => {
  const T = { STRIPE_PUBLISHABLE_KEY: "pk_test_FAKE", STRIPE_WEBHOOK_SECRET: "whsec_FAKE" };
  const L = { STRIPE_PUBLISHABLE_KEY: "pk_live_FAKE", STRIPE_WEBHOOK_SECRET: "whsec_FAKE" };
  it("rk_test_ works on staging, rk_live_ in production; rk_live_ outside production is off", () => {
    expect(stripeKeyStatus({ MOVERA_ENV: "staging", STRIPE_SECRET_KEY: "rk_test_FAKE", ...T })).toEqual({ mode: "test" });
    expect(stripeKeyStatus({ MOVERA_ENV: "production", STRIPE_SECRET_KEY: "rk_live_FAKE", ...L })).toEqual({ mode: "live" });
    expect(stripeKeyStatus({ MOVERA_ENV: "staging", STRIPE_SECRET_KEY: "rk_live_FAKE", ...L })).toEqual({ mode: "off", reason: "live_keys_outside_production" });
    // A missing MOVERA_ENV never allows live keys.
    expect(stripeKeyStatus({ STRIPE_SECRET_KEY: "sk_live_FAKE", ...L })).toEqual({ mode: "off", reason: "live_keys_outside_production" });
  });
  it("start-up: rk_live_ / sk_live_ with MOVERA_ENV staging or unset refuses to start; explicit production starts", () => {
    expect(() => refuseLiveKeysOutsideProduction({ MOVERA_ENV: "staging", STRIPE_SECRET_KEY: "rk_live_FAKE" })).toThrow(/refused to start/);
    expect(() => refuseLiveKeysOutsideProduction({ STRIPE_SECRET_KEY: "sk_live_FAKE" })).toThrow(/refused to start/);
    expect(() => refuseLiveKeysOutsideProduction({ STRIPE_SECRET_KEY: "rk_live_FAKE" })).toThrow(/refused to start/);
    expect(() => refuseLiveKeysOutsideProduction({ MOVERA_ENV: "production", STRIPE_SECRET_KEY: "rk_live_FAKE" })).not.toThrow();
  });
});

describe("SHOULD: a 400 on a capture is a refusal, not an outage", () => {
  it("the capture Stripe refuses (hold gone) is charged off-session in the same run", async () => {
    const { tripId } = await endedCardTrip(200, 300);
    fake.state.refuseCapture = true;
    await sweep();
    expect(fake.ops("charge")).toEqual([expect.objectContaining({ amountMinor: 200 })]);
    expect((await tripRow(tripId)).card_state).toBe("captured");
    expect(await sim.database.db.selectFrom("card_job_failures").selectAll().where("ref_id", "=", tripId).execute()).toEqual([]);
  });
});
