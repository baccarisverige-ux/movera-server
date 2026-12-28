import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe, settleTrip } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * L-HOLD-REFUND-RACE, PROOF ONLY (no repair in this branch). contract.json#cardPayments.refunds and src/payments/cardRefund.ts:18:
 * "A refund while the card is still held is not a Stripe refund: the end of the trip captures less". The card job reads
 * the ended rides with no lock (src/payments/rideCard.ts:777), reads the extra holds (:452) and captures at Stripe with the
 * due it read (:433), and only then reads the refund again under the lock (:443). A full refund that lands in between:
 * does the card get captured and the money queued back (a charge AND a refund on her statement) instead of the hold going?
 * F14 proof, then the small repair (ANSWERS-F 17:37): the job reads the refund again before each capture. A refund that
 * lands DURING a Stripe call is still taken and queued back (the window left; no money is lost).
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const tripRow = (tripId: string) => sim.database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();

/** A cash booking turned into an ended card ride whose main hold is `hold`, fare `fare` (as card_review2.test.ts). */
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
  const res = await owner.post(`/admin/trips/${tripId}/refund`, { amount: sek(amountMinor), reason: "full refund", expectedVersion: version });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
}
/** The full refund lands while the card job is at Stripe with its first capture (after its unlocked reads). */
function refundDuringFirstCapture(tripId: string, amountMinor: number) {
  let done = false;
  fake.state.probe = async (op) => {
    if (op !== "capture" || done) return;
    done = true;
    await refund(tripId, amountMinor);
  };
}
/** Two runs of the job: the second sends any card refund the first one queued. */
async function settle() {
  await cardSweep(sim.database.db, sim.clock.now);
  fake.state.probe = null;
  await cardSweep(sim.database.db, new Date(sim.clock.now.getTime() + 10 * 60_000));
}
async function numbers(tripId: string) {
  const t = await tripRow(tripId);
  const queued = await sim.database.db.selectFrom("card_ops").select(["status", "payload"]).where("kind", "=", "refund").where("ref_id", "=", tripId).execute();
  const out = { captured: fake.totalPaid(), stripeRefunds: fake.refunds.map((r) => r.amountMinor), queuedRefunds: queued.map((q) => `${q.status}:${(q.payload as { amountMinor: number }).amountMinor}`), cancels: fake.ops("cancel").length, card_state: t.card_state, refunded_minor: Number(t.refunded_minor) };
  console.log(`F14 ${tripId}:`, out);
  return out;
}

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
  fake.state.probe = null;
  setCardStripe(fake.api);
  await sim.database.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  await sim.database.db.updateTable("trips").set({ card_state: "released" }).where("card_state", "=", "held").execute();
  await sim.database.db.deleteFrom("card_job_failures").execute();
});

/** The job read the ride (no lock), then the full refund landed, then the job goes on with what it read. */
async function refundAfterTheRead(tripId: string, amountMinor: number) {
  const read = await tripRow(tripId);
  await refund(tripId, amountMinor);
  await settleTrip(sim.database.db, fake.card, read as never, sim.clock.now);
  await cardSweep(sim.database.db, new Date(sim.clock.now.getTime() + 10 * 60_000));
}

describe("L-HOLD-REFUND-RACE", () => {
  it("control: a full refund BEFORE the card job runs lets the hold go; nothing is taken, nothing refunded", async () => {
    const { tripId } = await endedCardTrip(2000, 3000);
    await refund(tripId, 2000);
    await settle();
    const n = await numbers(tripId);
    expect(n).toMatchObject({ captured: 0, stripeRefunds: [] });
  });

  it("a full refund landing after the job read the ride, before its capture (one hold): nothing taken, the hold goes", async () => {
    const { tripId } = await endedCardTrip(2000, 3000);
    await refundAfterTheRead(tripId, 2000);
    const n = await numbers(tripId);
    expect(n.refunded_minor, "setup: the refund landed").toBe(2000);
    // The rule: a refund while held is not a Stripe refund; nothing is taken from her card.
    expect({ captured: n.captured, stripeRefunds: n.stripeRefunds, cancels: n.cancels }).toEqual({ captured: 0, stripeRefunds: [], cancels: 1 });
  });

  it("a full refund landing after the job read the ride (main hold + the extra hold of a route change): nothing taken", async () => {
    const { tripId } = await endedCardTrip(2000, 1000, 1000);
    await refundAfterTheRead(tripId, 2000);
    const n = await numbers(tripId);
    expect(n.refunded_minor, "setup: the refund landed").toBe(2000);
    expect({ captured: n.captured, stripeRefunds: n.stripeRefunds }).toEqual({ captured: 0, stripeRefunds: [] });
  });

  it("a full refund landing during the main capture (+ an extra hold, read at :452): the extra hold is not taken", async () => {
    const { tripId } = await endedCardTrip(2000, 1000, 1000);
    refundDuringFirstCapture(tripId, 2000);
    await settle();
    const n = await numbers(tripId);
    expect(n.refunded_minor, "setup: the refund landed").toBe(2000);
    // The main capture was already at Stripe: it is taken and queued back. The extra hold is read again and let go.
    expect({ captured: n.captured, stripeRefunds: n.stripeRefunds }).toEqual({ captured: 1000, stripeRefunds: [1000] });
  });

  it("the window left: a full refund landing during the Stripe call itself (one hold) is taken and queued back, never lost", async () => {
    const { tripId } = await endedCardTrip(2000, 3000);
    refundDuringFirstCapture(tripId, 2000);
    await settle();
    const n = await numbers(tripId);
    expect(n.refunded_minor, "setup: the refund landed").toBe(2000);
    expect({ captured: n.captured, stripeRefunds: n.stripeRefunds, card_state: n.card_state }).toEqual({ captured: 2000, stripeRefunds: [2000], card_state: "captured" });
  });
});
