import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { STRIPE_API_VERSION } from "../../src/payments/stripe.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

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
async function endedCardTrip(end: "completed" | "cancelled_by_rider", holdGone = false, HOLD_ = HOLD, FARE_ = FARE): Promise<{ tripId: string; pi: string }> {
  const tripId = (await rider.book()).tripId;
  const pi = (await fake.card.hold({ amountMinor: HOLD_, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: `pm_card__${rider.id}`, metadata: { purpose: "ride_fare", tripId }, idempotencyKey: `b1:${tripId}` })).id;
  await sim.database.db
    .updateTable("trips")
    .set({ status: end, ended_at: sim.clock.now, payment_method: "card", payment_status: end === "completed" ? "captured" : "authorized", fare_minor: FARE_, wallet_applied_minor: 0, payment_method_id: `pm_card__${rider.id}`, payment_intent_id: pi, hold_amount_minor: HOLD_, hold_expires_at: new Date(sim.clock.now.getTime() + (holdGone ? -1000 : 3 * 86_400_000)), card_state: "held" })
    .where("trip_id", "=", tripId)
    .execute();
  // Gone means gone at Stripe too (a hold still good there is taken: leading session 2026-12-23).
  if (holdGone) fake.holds.find((h) => h.id === pi)!.status = "canceled";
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
/** charge.refunded; the version is the webhook's own, as production receives it. It decides nothing (see the last block). */
async function chargeRefunded(pi: string, money: { captured: number | null; refunded: number; amount?: number | undefined; /** null = the event names none */ version?: string | null; capturedFlag?: boolean }) {
  const amount = "amount" in money ? money.amount : HOLD;
  const body = {
    id: `evt_b1_${++n}`,
    object: "event",
    ...(money.version === null ? {} : { api_version: money.version ?? "2026-10-28.endive" }),
    type: "charge.refunded",
    data: {
      object: {
        id: `ch_b1_${pi}`,
        object: "charge",
        ...(amount === undefined ? {} : { amount }),
        amount_captured: money.captured,
        amount_refunded: money.refunded,
        captured: money.capturedFlag ?? (money.captured !== null && money.captured !== 0),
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
/** The capture was made by hand at Stripe: Movera's own step says so (rideCard.ts afterRefusedCapture). */
const byHand = (tripId: string) => sim.database.db.updateTable("card_ops").set({ result: JSON.stringify({ outcome: "captured_outside" }) }).where("op_key", "=", `ride_capture:${tripId}`).execute();
const alarms = async (tripId: string) =>
  (await sim.database.db.selectFrom("card_alerts").select(["title", "detail"]).where("trip_id", "=", tripId).where("alert_key", "like", "refund_outside:%").orderBy("alert_key").execute()).map((a) => `${a.title}: ${String(a.detail).replace(/^pi_\S+ · /, "")}`);

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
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

/** Not captured by Movera: only then the released part may be outside amount_refunded (rule 3 of reallyRefunded). */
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
    await byHand(tripId);
    await chargeRefunded(pi, money);
    expect(await alarms(tripId)).toHaveLength(1);
  });
  it("basil: Movera's own refund of 300 gives no alarm", async () => {
    const { tripId, pi } = await endedCardTrip("completed");
    await moveraRefund(tripId, 300);
    await chargeRefunded(pi, { captured: 300, refunded: 300, version: "2025-03-31.basil" });
    expect(await alarms(tripId)).toEqual([]);
  });
  it("our Stripe version is unchanged", () => {
    expect(STRIPE_API_VERSION, "raising STRIPE_API_VERSION changes what amount_refunded means: read cardEvents.ts rule (2) first").toBe("2024-06-20");
  });
});

/**
 * Measured on Stripe's TEST side with our own requests (2026-12-22). The event's api_version is the webhook's own
 * (2026-10-28.endive); our requests use 2024-06-20. The version of the REQUEST that cancelled or captured the hold decides
 * whether the released part is inside amount_refunded, never the version of the event:
 *   hold cancelled by us:                                    amount 13080, captured 0,     refunded 13080
 *   part captured by us, then 100 refunded:                  amount 13080, captured 10900, refunded 2280
 *   part captured by us, then 5000 refunded:                 amount 13080, captured 10900, refunded 7180
 *   part captured with 2026-10-28, then 5000 refunded:       amount 13080, captured 10900, refunded 5000
 * "Only the rest released" (2180) is the first of the two refunds Stripe lists for the 2280 charge.
 */
describe("B1: the numbers decide, with the real events of Stripe's TEST side", () => {
  const version = "2026-10-28.endive";
  const amount = 13_080;
  const real = (end: "completed" | "cancelled_by_rider" = "completed", fare = 10_900) => endedCardTrip(end, false, amount, fare);
  const alarm = (refunded: number, released: number, known: number) => [`A card refund was made outside Movera: ${refunded} refunded at Stripe, ${released} of it a released hold, ${known} by Movera`];
  const event = (pi: string, captured: number | null, refunded: number) => chargeRefunded(pi, { amount, captured, refunded, version });

  it("1. cancelled by us (13080 / 0 / 13080), and 8. written the new way (13080 / 0 / 0): no alarm", async () => {
    for (const refunded of [13_080, 0]) {
      const { tripId, pi } = await real("cancelled_by_rider");
      await event(pi, 0, refunded);
      expect(await alarms(tripId), String(refunded)).toEqual([]);
    }
  });
  it("2. part captured by us, only the rest released (13080 / 10900 / 2180): no alarm", async () => {
    const { tripId, pi } = await real();
    await event(pi, 10_900, 2_180);
    expect(await alarms(tripId)).toEqual([]);
  });
  it.each([[5_000, 7_180], [100, 2_280]])("3. and 4. part captured by us, then %i refunded (13080 / 10900 / %i): by Movera no alarm, in the dashboard an alarm", async (back, refunded) => {
    const ours = await real();
    await moveraRefund(ours.tripId, back);
    await event(ours.pi, 10_900, refunded);
    expect(await alarms(ours.tripId)).toEqual([]);
    const outside = await real();
    await event(outside.pi, 10_900, refunded);
    expect(await alarms(outside.tripId)).toEqual(alarm(refunded, 2_180, 0));
  });
  it("5. and 6. captured by hand with the new version, 5000 refunded (13080 / 10900 / 5000): by Movera no alarm, in the dashboard an alarm", async () => {
    const ours = await real();
    await moveraRefund(ours.tripId, 5_000);
    await byHand(ours.tripId);
    await event(ours.pi, 10_900, 5_000);
    expect(await alarms(ours.tripId)).toEqual([]);
    const outside = await real();
    await byHand(outside.tripId);
    await event(outside.pi, 10_900, 5_000);
    expect(await alarms(outside.tripId)).toEqual(alarm(5_000, 0, 0));
  });
  it("7. more refunded than captured (13080 / 2000 / 12080): 1000 by Movera no alarm, in the dashboard an alarm", async () => {
    const ours = await real("completed", 2_000);
    await moveraRefund(ours.tripId, 1_000);
    await event(ours.pi, 2_000, 12_080);
    expect(await alarms(ours.tripId)).toEqual([]);
    const outside = await real("completed", 2_000);
    await event(outside.pi, 2_000, 12_080);
    expect(await alarms(outside.tripId)).toEqual(alarm(12_080, 11_080, 0));
  });
  it("9. captured but without a usable amount_captured: an alarm when more is refunded than Movera sent", async () => {
    for (const captured of [null, "10900"]) {
      const { tripId, pi } = await real();
      await chargeRefunded(pi, { amount, captured: captured as never, refunded: 2_180, version, capturedFlag: true });
      expect(await alarms(tripId), String(captured)).toEqual(alarm(2_180, 0, 0));
    }
  });
  it("the event comes before our own capture is written down: no alarm; another captured sum than ours: an alarm", async () => {
    const early = await real();
    await sim.database.db.updateTable("card_ops").set({ status: "pending", stripe_id: null }).where("op_key", "=", `ride_capture:${early.tripId}`).execute();
    await event(early.pi, 10_900, 2_180);
    expect(await alarms(early.tripId)).toEqual([]);
    const other = await real();
    await event(other.pi, 10_000, 3_080);
    expect(await alarms(other.tripId)).toEqual(alarm(3_080, 0, 0));
  });
  it("an extra hold of a route change, part captured by us: no alarm", async () => {
    const { tripId } = await real();
    const extra = (await fake.card.hold({ amountMinor: amount, currency: "SEK", customerId: "c", paymentMethodId: `pm_card__${rider.id}`, metadata: { purpose: "ride_fare_extra", tripId }, idempotencyKey: `b1x:${tripId}` })).id;
    await sim.database.db.insertInto("trip_card_holds").values({ payment_intent_id: extra, trip_id: tripId, change_id: "chg_b1", amount_minor: amount, hold_expires_at: new Date(sim.clock.now.getTime() + 86_400_000), status: "held", created_at: sim.clock.now } as never).execute();
    await sim.database.db.updateTable("trips").set({ card_state: "held", fare_minor: 21_800 }).where("trip_id", "=", tripId).execute();
    await cardSweep(sim.database.db, sim.clock.now);
    expect(fake.ops("capture").at(-1), "setup: the extra hold is captured").toMatchObject({ paymentIntentId: extra, amountMinor: 10_900 });
    await event(extra, 10_900, 2_180);
    expect(await alarms(tripId)).toEqual([]);
  });
});
