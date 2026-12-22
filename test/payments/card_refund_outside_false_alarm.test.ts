import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { STRIPE_API_VERSION } from "../../src/payments/stripe.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * B1 (PROD 2026-12-21, plan job 1): "A card refund was made outside Movera" although nobody refunded anything.
 *
 * The shape of the events. NOT saved from PROD (the server stores only the event id and type). It is built from:
 *   - Stripe's Charge object (docs.stripe.com/api/charges/object): amount, amount_captured, amount_refunded, captured,
 *     refunded; and
 *   - Stripe's changelog 2025-03-31.basil "Partially capturing or canceling payments no longer creates a Refund"
 *     (docs.stripe.com/changelog/basil/2025-03-31/remove-refund-from-partial-capture-and-payment-cancellation-flow).
 *     BEFORE that version (ours: STRIPE_API_VERSION 2024-06-20) a cancelled hold and the not captured part of a hold ARE a
 *     Refund: they are in amount_refunded, refunded is true after a cancel, amount_captured is null after a cancel, and
 *     charge.refunded is sent.
 *   - The two alert texts seen on PROD fit it: "360 refunded at Stripe, 0 by Movera" (cancelled), "360 refunded at Stripe,
 *     300 by Movera" (360 held, 300 captured, 300 refunded by the admin: 60 released + 300).
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
let n = 0;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const HOLD = 360;
const FARE = 300;

/** A cash booking turned into an ended card ride with a hold of 3.60 (as test/payments/card_review2.test.ts). */
async function endedCardTrip(end: "completed" | "cancelled_by_rider", holdGone = false): Promise<{ tripId: string; pi: string }> {
  const tripId = (await rider.book()).tripId;
  const pi = (await fake.card.hold({ amountMinor: HOLD, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: `pm_card__${rider.id}`, metadata: { purpose: "ride_fare", tripId }, idempotencyKey: `b1:${tripId}` })).id;
  await sim.database.db
    .updateTable("trips")
    .set({ status: end, ended_at: sim.clock.now, payment_method: "card", payment_status: end === "completed" ? "captured" : "authorized", fare_minor: FARE, wallet_applied_minor: 0, payment_method_id: `pm_card__${rider.id}`, payment_intent_id: pi, hold_amount_minor: HOLD, hold_expires_at: new Date(sim.clock.now.getTime() + (holdGone ? -1000 : 3 * 86_400_000)), card_state: "held" })
    .where("trip_id", "=", tripId)
    .execute();
  await cardSweep(sim.database.db, sim.clock.now); // the server's own card job: captures 300, or cancels the hold
  return { tripId, pi };
}
/** The admin's own "Give money back", sent to Stripe by the card job. */
async function moveraRefund(tripId: string, amountMinor: number) {
  const version = (await owner.trip(tripId))["version"];
  const res = await owner.post(`/admin/trips/${tripId}/refund`, { amount: sek(amountMinor), reason: "test refund", expectedVersion: version });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  await cardSweep(sim.database.db, sim.clock.now);
  expect(fake.refunds.at(-1)).toMatchObject({ amountMinor });
}
/** charge.refunded as Stripe sends it for API versions before 2025-03-31.basil (see the top of this file). */
async function chargeRefunded(pi: string, money: { captured: number | null; refunded: number; amount?: number | undefined; /** null = the event names none */ version?: string | null }) {
  const amount = "amount" in money ? money.amount : HOLD;
  const body = {
    id: `evt_b1_${++n}`,
    object: "event",
    ...(money.version === null ? {} : { api_version: money.version ?? "2024-06-20" }),
    type: "charge.refunded",
    data: {
      object: {
        id: `ch_b1_${pi}`,
        object: "charge",
        ...(amount === undefined ? {} : { amount }),
        amount_captured: money.captured,
        amount_refunded: money.refunded,
        captured: money.captured !== null,
        currency: "sek",
        paid: true,
        payment_intent: pi,
        refunded: money.refunded === amount,
        status: "succeeded",
      },
    },
  };
  const { raw, header } = fake.signed(body, sim.clock.now);
  const res = await sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe", headers: { "content-type": "application/json", "stripe-signature": header }, payload: raw });
  expect(res.statusCode, res.body).toBe(200);
}
const alarms = async (tripId: string) =>
  (await sim.database.db.selectFrom("card_alerts").select(["title", "detail"]).where("trip_id", "=", tripId).where("alert_key", "like", "refund_outside:%").orderBy("alert_key").execute()).map((a) => `${a.title}: ${String(a.detail).replace(/^pi_\S+ · /, "")}`);

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  await sim.driver(0, PLACES.nearSergels);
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
});

describe("B1: money that was only held and released is not a refund made outside Movera", () => {
  it("ride cancelled: 360 held, 0 captured, the hold released: no alarm", async () => {
    const { tripId, pi } = await endedCardTrip("cancelled_by_rider");
    expect(fake.ops("cancel")).toEqual([{ op: "cancel", id: pi }]);
    await chargeRefunded(pi, { captured: null, refunded: 360 });
    expect(await alarms(tripId)).toEqual([]);
  });
  it("the same with amount_captured 0 instead of null: no alarm", async () => {
    const { tripId, pi } = await endedCardTrip("cancelled_by_rider");
    await chargeRefunded(pi, { captured: 0, refunded: 360 });
    expect(await alarms(tripId)).toEqual([]);
  });
  it("ride finished: 360 held, 300 captured, 60 released: no alarm", async () => {
    const { tripId, pi } = await endedCardTrip("completed");
    expect(fake.totalPaid()).toBe(300);
    await chargeRefunded(pi, { captured: 300, refunded: 60 });
    expect(await alarms(tripId)).toEqual([]);
  });
  it("then the admin refunds the whole 300 in Movera: no alarm", async () => {
    const { tripId, pi } = await endedCardTrip("completed");
    await moveraRefund(tripId, 300);
    await chargeRefunded(pi, { captured: 300, refunded: 360 });
    expect(await alarms(tripId)).toEqual([]);
  });
  it("then the admin refunds a part (100) in Movera: no alarm", async () => {
    const { tripId, pi } = await endedCardTrip("completed");
    await moveraRefund(tripId, 100);
    await chargeRefunded(pi, { captured: 300, refunded: 160 });
    expect(await alarms(tripId)).toEqual([]);
  });
});

describe("B1: a real refund made in Stripe's dashboard still gives the alarm", () => {
  it("300 refunded in the dashboard, 0 by Movera: one alarm that names the total, the released part and Movera's own", async () => {
    const { tripId, pi } = await endedCardTrip("completed");
    await chargeRefunded(pi, { captured: 300, refunded: 360 });
    expect(await alarms(tripId)).toEqual(["A card refund was made outside Movera: 360 refunded at Stripe, 60 of it a released hold, 0 by Movera"]);
  });
  it("guard (green before and after the fix): 300 refunded in the dashboard gives an alarm", async () => {
    const { tripId, pi } = await endedCardTrip("completed");
    await chargeRefunded(pi, { captured: 300, refunded: 360 });
    expect(await alarms(tripId)).toHaveLength(1);
  });
  it("guard: 100 by Movera, then 50 more in the dashboard gives an alarm", async () => {
    const { tripId, pi } = await endedCardTrip("completed");
    await moveraRefund(tripId, 100);
    await chargeRefunded(pi, { captured: 300, refunded: 210 });
    expect(await alarms(tripId)).toHaveLength(1);
  });
  it("guard: a dashboard refund of 1 öre on a fully captured hold gives an alarm", async () => {
    const { tripId, pi } = await endedCardTrip("completed");
    await chargeRefunded(pi, { captured: 360, refunded: 1 });
    expect(await alarms(tripId)).toHaveLength(1);
  });
  it("guard: 1 öre in the dashboard on a part capture (300 of 360) gives an alarm", async () => {
    const { tripId, pi } = await endedCardTrip("completed");
    await chargeRefunded(pi, { captured: 300, refunded: 61 });
    expect(await alarms(tripId)).toHaveLength(1);
  });
  it("guard: the hold was gone and the ride charged again on a new intent: a dashboard refund there gives an alarm", async () => {
    const { tripId, pi } = await endedCardTrip("completed", true);
    const op = await sim.database.db.selectFrom("card_ops").select("stripe_id").where("op_key", "=", `ride_extra:${tripId}:${FARE}`).executeTakeFirstOrThrow();
    expect(op.stripe_id).not.toBe(pi);
    await chargeRefunded(op.stripe_id!, { amount: FARE, captured: FARE, refunded: 50 });
    expect(await alarms(tripId)).toHaveLength(1);
  });
});

describe("B1: every doubt ends in an alarm", () => {
  it.each([
    ["basil: a real refund of 50 (the 60 released are not in the number)", { captured: 300, refunded: 50, version: "2025-03-31.basil" }],
    ["basil: a real refund of 1 öre", { captured: 300, refunded: 1, version: "2025-03-31.basil" }],
    ["a later version", { captured: 300, refunded: 50, version: "2026-01-28.clover" }],
    ["no api_version", { captured: 300, refunded: 50, version: null }],
    ["an api_version that is not a date", { captured: 300, refunded: 50, version: "latest" }],
    ["no amount", { captured: 300, refunded: 50, amount: undefined }],
  ])("guard: %s gives an alarm", async (_name, money) => {
    const { tripId, pi } = await endedCardTrip("completed");
    await chargeRefunded(pi, money);
    expect(await alarms(tripId)).toHaveLength(1);
  });
  it("basil: Movera's own refund of 300 gives no alarm", async () => {
    const { tripId, pi } = await endedCardTrip("completed");
    await moveraRefund(tripId, 300);
    await chargeRefunded(pi, { captured: 300, refunded: 300, version: "2025-03-31.basil" });
    expect(await alarms(tripId)).toEqual([]);
  });
  it("our Stripe version is unchanged: raising it changes what amount_refunded means (read cardEvents.ts releasedInRefunded first)", () => {
    expect(STRIPE_API_VERSION).toBe("2024-06-20");
  });
});
