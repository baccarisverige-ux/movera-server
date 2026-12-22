import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { nextRideTakesDebts } from "../../src/payments/cardDebtPay.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { Sim, type Rider } from "../e2e/harness.js";
import { insertRider, insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";

/**
 * Plan job 7, points 1a + 1b (Fable GO 2026-12-22): a card debt is never charged twice. Stripe took a Pay now but its answer
 * was lost (a time-out, a restart): that charge is finished under its OWN key before any new try of the debt.
 */
const fake = cardFake();
const realCharge = fake.card.charge.bind(fake.card);
let sim: Sim;
let rider: Rider;
let t0: Date;
let n = 0;
const MIN = 60_000;
const H = 60 * MIN;
const DAY = 24 * H;
const db = () => sim.database.db;
const at = (ms: number) => new Date(t0.getTime() + ms);
const job = (ms: number) => cardJobRun(db(), at(ms));
const pm = (riderId: string, card = 1) => `pm_card__${riderId}${card === 1 ? "" : `__${card}`}`;
const debtRow = (id: string) => db().selectFrom("rider_card_debts").selectAll().where("debt_id", "=", id).executeTakeFirstOrThrow();
const tries = async (id: string) => (await db().selectFrom("rider_card_debt_tries").select(["kind", "result"]).where("debt_id", "=", id).orderBy("n").execute()).map((r) => `${r.kind} ${r.result}`);
const keysOf = (id: string) => new Set(fake.ops("charge").filter((c) => (c["metadata"] as Record<string, string>)["debtId"] === id).map((c) => c["idempotencyKey"]));

async function debt(riderId: string, o: { status?: "open" | "next_payment"; retries?: number } = {}): Promise<{ tripId: string; debtId: string }> {
  const tripId = await insertTrip(db(), riderId, { status: "completed" });
  await db().updateTable("trips").set({ zone_id: "Z001", payment_method: "card", payment_status: "captured", card_state: "debt", fare_minor: 700, ended_at: t0 }).where("trip_id", "=", tripId).execute();
  const debtId = `cdb_twice_${++n}_${tripId}`;
  await db().insertInto("rider_card_debts").values({ debt_id: debtId, rider_id: riderId, trip_id: tripId, currency: "SEK", amount_minor: 700, payment_method_id: pm(riderId), retries: o.retries ?? 0, next_retry_at: null, status: o.status ?? "open", created_at: t0, paid_at: null }).execute();
  return { tripId, debtId };
}
/** The next charge: `took` = Stripe took the money, or never got the call; the server hears nothing either way. */
function loseAnswer(took: boolean, times = 1) {
  let left = times;
  fake.card.charge = async (i) => {
    if (left > 0) {
      left--;
      if (took) await realCharge(i);
      throw new Error("The operation was aborted due to timeout");
    }
    return realCharge(i);
  };
}
const payNow = (tripId: string, card = 1) => rider.post(`/rider/card-debts/${tripId}/pay`, { paymentMethodId: pm(rider.id, card) });

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  const owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, cardDebtRetry: { enabled: true, triesPerDay: 1, maxTries: 8 } }));
  for (const card of [1, 2]) await db().insertInto("rider_cards").values({ payment_method_id: pm(rider.id, card), rider_id: rider.id, brand: "visa", last4: "4242", created_at: sim.clock.now, removed_at: null, consent_at: sim.clock.now }).execute();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  fake.card.charge = realCharge;
  setCardStripe(fake.api);
  sim.clock.now = new Date(sim.clock.now.getTime() + H);
  t0 = sim.clock.now;
  await db().updateTable("rider_card_debts").set({ status: "waived" }).where("status", "in", ["open", "next_payment"]).execute();
  await db().deleteFrom("card_job_failures").execute();
});

describe("1a: Stripe took a Pay now, its answer was lost", () => {
  it("the card job finds it under its own key: charged once, one try, paid; the daily try adds nothing", async () => {
    const { tripId, debtId } = await debt(rider.id);
    loseAnswer(true);
    expect((await payNow(tripId)).status).toBeGreaterThanOrEqual(500);
    for (let h = 1; h <= 48; h++) await job(h * H);
    expect({ status: (await debtRow(debtId)).status, taken: fake.totalPaid(), tries: await tries(debtId), refunds: fake.refunds.length }).toEqual({ status: "paid", taken: 700, tries: ["pay_now paid"], refunds: 0 });
    expect(keysOf(debtId).size).toBe(1);
  });
  it("the job runs for the first time a day later (the daily try is due in the same run): still charged once", async () => {
    const { tripId, debtId } = await debt(rider.id);
    loseAnswer(true);
    await payNow(tripId);
    for (const h of [23, 24, 48]) await job(h * H);
    expect([(await debtRow(debtId)).status, fake.totalPaid()]).toEqual(["paid", 700]);
  });
  it.each([[1, "the same card"], [2, "another card"]])("a second tap after 31 minutes with %s (%s): paid from the first charge, nothing taken again", async (card) => {
    const { tripId, debtId } = await debt(rider.id);
    loseAnswer(true);
    await payNow(tripId);
    sim.clock.now = at(31 * MIN);
    const res = await payNow(tripId, card);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body["status"]).toBe("paid");
    expect([fake.totalPaid(), await tries(debtId)]).toEqual([700, ["pay_now paid"]]);
  });
  it("a second tap at once: paid from the first charge, nothing taken again", async () => {
    const { tripId, debtId } = await debt(rider.id);
    loseAnswer(true);
    await payNow(tripId);
    const res = await payNow(tripId, 2);
    expect([res.status, fake.totalPaid(), await tries(debtId)]).toEqual([200, 700, ["pay_now paid"]]);
  });
  it("two taps at once after 31 minutes: charged once", async () => {
    const { tripId, debtId } = await debt(rider.id);
    loseAnswer(true);
    await payNow(tripId);
    sim.clock.now = at(31 * MIN);
    await Promise.all([payNow(tripId), payNow(tripId, 2)]);
    await job(2 * H);
    expect([(await debtRow(debtId)).status, fake.totalPaid()]).toEqual(["paid", 700]);
  });
  it("the next ride does not take the debt beside it", async () => {
    const { tripId, debtId } = await debt(rider.id, { status: "next_payment", retries: 8 });
    loseAnswer(true);
    await payNow(tripId);
    const ride = { trip_id: "trp_next", rider_id: rider.id, currency: "SEK", payment_method_id: pm(rider.id, 2), payment_method: "card" };
    expect(await nextRideTakesDebts(db(), fake.card, ride, at(40 * MIN))).toBe(0);
    expect(fake.totalPaid()).toBe(700);
    await job(H);
    expect([(await debtRow(debtId)).status, fake.totalPaid()]).toEqual(["paid", 700]);
  });
  it("Stripe answered and the server stopped before it was recorded: the daily try does not charge again", async () => {
    const { debtId } = await debt(rider.id);
    await db().insertInto("card_ops").values({ op_key: `card_debt:${debtId}:pay:done`, kind: "charge", ref_id: debtId, status: "done", stripe_id: "pi_done_1", result: JSON.stringify({}), payload: JSON.stringify({ amountMinor: 700, kind: "pay_now", paymentMethodId: pm(rider.id), offSession: false }), created_at: at(MIN), done_at: at(MIN) }).execute();
    for (const h of [25, 26]) await job(h * H); // the daily try is due in the first of these runs
    expect([(await debtRow(debtId)).status, fake.ops("charge").length]).toEqual(["paid", 0]);
  });
});

describe("Stripe never got the lost Pay now", () => {
  it("declined when it is finished: one try; the daily try goes on as before", async () => {
    const { tripId, debtId } = await debt(rider.id);
    loseAnswer(false);
    await payNow(tripId);
    fake.state.declineCharge = true;
    fake.state.chargeDeclineCode = "insufficient_funds";
    await job(H);
    expect([await tries(debtId), (await debtRow(debtId)).status]).toEqual([["pay_now declined"], "open"]);
    fake.state.declineCharge = false;
    for (const h of [26, 27]) await job(h * H);
    expect([await tries(debtId), (await debtRow(debtId)).status, fake.totalPaid()]).toEqual([["pay_now declined", "daily paid"], "paid", 700]);
  });
  it("a second tap with another card after 31 minutes: the first is declined, the new card pays, once", async () => {
    const { tripId, debtId } = await debt(rider.id);
    loseAnswer(false);
    await payNow(tripId);
    sim.clock.now = at(31 * MIN);
    fake.card.charge = async (i) => {
      fake.state.declineCharge = i.paymentMethodId === pm(rider.id);
      return realCharge(i);
    };
    const res = await payNow(tripId, 2);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect([await tries(debtId), fake.totalPaid()]).toEqual([["pay_now declined", "pay_now paid"], 700]);
  });
  it("Stripe stays silent: the charge is only sent again under its own key, never under a new one", async () => {
    const { tripId, debtId } = await debt(rider.id);
    loseAnswer(true, 1000);
    await payNow(tripId);
    sim.clock.now = at(31 * MIN);
    expect((await payNow(tripId, 2)).status).toBeGreaterThanOrEqual(409);
    for (let h = 1; h <= 19; h++) await job(h * H);
    expect([keysOf(debtId).size, fake.totalPaid(), await tries(debtId)]).toEqual([1, 700, []]);
  });
});

describe("1b: an erased rider's hanging Pay now no longer blocks the write-off", () => {
  async function erased() {
    const riderId = await insertRider(db());
    await db().updateTable("riders").set({ last_seen_zone_id: "Z001", language: "en", erased_at: t0 }).where("rider_id", "=", riderId).execute();
    const { debtId } = await debt(riderId, { status: "next_payment", retries: 8 });
    const payload = { amountMinor: 700, currency: "SEK", customerId: `cus_${riderId}`, paymentMethodId: pm(riderId), metadata: { purpose: "ride_debt", debtId, riderId }, kind: "pay_now", offSession: false };
    await db().insertInto("card_ops").values({ op_key: `card_debt:${debtId}:pay:hangs`, kind: "charge", ref_id: debtId, status: "pending", stripe_id: null, result: null, payload: JSON.stringify(payload), created_at: t0, done_at: null }).execute();
    return { debtId, payload };
  }
  it("the card says no: recorded, then written off", async () => {
    const { debtId } = await erased();
    fake.state.declineCharge = true;
    for (const h of [1, 2, 3]) await job(h * H);
    expect([(await debtRow(debtId)).status, await tries(debtId)]).toEqual(["written_off", ["pay_now declined"]]);
  });
  it("Stripe had taken it, found 3 days later by its key: paid, never sent again", async () => {
    const { debtId, payload } = await erased();
    await realCharge({ ...payload, metadata: { ...payload.metadata, op: `card_debt:${debtId}:pay:hangs` }, idempotencyKey: `card_debt:${debtId}:pay:hangs` });
    const sent = fake.ops("charge").length;
    await job(3 * DAY);
    expect([(await debtRow(debtId)).status, fake.ops("charge").length, fake.totalPaid()]).toEqual(["paid", sent, 700]);
  });
});
