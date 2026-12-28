import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { nextRideTakesDebts } from "../../src/payments/cardDebtPay.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { Sim, type Rider } from "../e2e/harness.js";
import { insertRider, insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * Plan job 7, points 1a + 1b (Fable GO 2026-12-22): a card debt is never charged twice. Stripe took a Pay now but its answer
 * was lost (a time-out, a restart): that charge is finished under its OWN key before any new try of the debt.
 */
const fake = cardFake();
const realCharge = fake.card.charge.bind(fake.card);
const found = fake.card.findIntentByOp;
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
  await bankPayoutsOnEverywhere(sim.database.db);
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
  fake.card.findIntentByOp = found;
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

describe("Fable 1: an intent that is not decided at Stripe is never recorded as declined", () => {
  /** A Pay now whose answer was lost more than 20 hours ago: the server looks it up by its key and finds `status`. */
  async function foundLater(status: string, kind: "pay_now" | "daily" = "pay_now") {
    const { debtId } = await debt(rider.id);
    const key = kind === "pay_now" ? `card_debt:${debtId}:pay:lost` : `card_debt:${debtId}:0`;
    const payload = { amountMinor: 700, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: pm(rider.id), metadata: { purpose: "ride_debt", debtId, riderId: rider.id }, kind, offSession: kind !== "pay_now" };
    await db().insertInto("card_ops").values({ op_key: key, kind: "charge", ref_id: debtId, status: "pending", stripe_id: null, result: null, payload: JSON.stringify(payload), created_at: t0, done_at: null }).execute();
    const pi = `pi_found_${++n}`;
    fake.holds.push({ id: pi, status, amountMinor: 700, currency: "SEK", paymentMethodId: pm(rider.id), metadata: { op: key }, clientSecret: "x" });
    const real = fake.card.findIntentByOp;
    fake.card.findIntentByOp = async (k) => (k === key ? { ...fake.holds.find((h) => h.id === pi)! } : real(k));
    return { debtId, key, pi, intent: () => fake.holds.find((h) => h.id === pi)! };
  }
  it("processing: stays waiting, nothing new is charged; once it succeeded: paid, taken once", async () => {
    const { debtId, intent } = await foundLater("processing");
    for (const h of [21, 22, 26, 50]) await job(h * H);
    expect([(await debtRow(debtId)).status, await tries(debtId), fake.ops("charge").length]).toEqual(["open", [], 0]);
    intent().status = "succeeded";
    for (const h of [60, 61]) await job(h * H);
    expect([(await debtRow(debtId)).status, await tries(debtId), fake.ops("charge").length]).toEqual(["paid", ["pay_now paid"], 0]);
  });
  it("processing on a daily try: the same", async () => {
    const { debtId, intent } = await foundLater("processing", "daily");
    for (const h of [25, 26, 50]) await job(h * H);
    expect([(await debtRow(debtId)).status, await tries(debtId), fake.ops("charge").length]).toEqual(["open", [], 0]);
    intent().status = "succeeded";
    for (const h of [60, 61]) await job(h * H);
    expect([(await debtRow(debtId)).status, await tries(debtId), fake.ops("charge").length]).toEqual(["paid", ["daily paid"], 0]);
  });
  it("requires_action: cancelled at Stripe first, never counted as a try; only then the daily try charges", async () => {
    const { debtId, pi, intent } = await foundLater("requires_action");
    for (const h of [21, 22, 23]) await job(h * H);
    expect([intent().status, fake.ops("cancel").map((c) => c["id"]), await tries(debtId)]).toEqual(["canceled", [pi], []]);
    for (const h of [26, 27]) await job(h * H);
    expect([(await debtRow(debtId)).status, await tries(debtId), fake.totalPaid()]).toEqual(["paid", ["daily paid"], 700]);
  });
  it("requires_action that cannot be cancelled: stays waiting, nothing new is charged", async () => {
    const { debtId, intent } = await foundLater("requires_action");
    fake.state.cancelOutages = 1000;
    for (const h of [21, 22, 26, 50]) await job(h * H);
    expect([intent().status, await tries(debtId), fake.ops("charge").length]).toEqual(["requires_action", [], 0]);
  });
  it("requires_action on a daily try: cancelled first; the cancel fails and the rider had just confirmed: paid", async () => {
    const a = await foundLater("requires_action", "daily");
    for (const h of [25, 26]) await job(h * H);
    expect([a.intent().status, await tries(a.debtId)]).toEqual(["canceled", ["daily declined"]]);
    const b = await foundLater("requires_action", "daily");
    const cancel = fake.card.cancel;
    fake.card.cancel = async () => {
      b.intent().status = "succeeded";
      throw new Error("You cannot cancel this PaymentIntent because it has a status of succeeded.");
    };
    for (const h of [25, 26]) await job(h * H);
    fake.card.cancel = cancel;
    expect([(await debtRow(b.debtId)).status, fake.ops("charge").length]).toEqual(["paid", 0]);
  });
  it("Stripe answers 'processing' at once: 409, then found paid; never charged again", async () => {
    const { tripId, debtId } = await debt(rider.id);
    fake.card.charge = async (i) => {
      const answer = await realCharge(i);
      fake.holds.push({ id: answer.id, status: "processing", amountMinor: 700, currency: "SEK", paymentMethodId: pm(rider.id), metadata: {}, clientSecret: "x" });
      return { ...answer, status: "processing" };
    };
    const res = await payNow(tripId);
    expect([res.status, res.body["reason"]]).toEqual([409, "card_job_running"]);
    fake.holds.at(-1)!.status = "succeeded";
    fake.card.charge = realCharge;
    for (const h of [1, 2, 26]) await job(h * H);
    expect([(await debtRow(debtId)).status, await tries(debtId), fake.totalPaid()]).toEqual(["paid", ["pay_now paid"], 700]);
  });
});

describe("Fable 2: whatever blocks a new try is finished by the job, or a person is told", () => {
  const stuck = async (debtId: string) => (await db().selectFrom("card_alerts").select(["alert_key", "solved_at"]).where("alert_key", "like", `card_debt_stuck:%${debtId}%`).execute()).map((a) => a.solved_at !== null);
  const op = (debtId: string, tail: string, status: "pending" | "done", ageMs: number) => {
    const payload = { amountMinor: 700, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: pm(rider.id), metadata: { purpose: "ride_debt", debtId }, kind: "daily", offSession: true };
    return db().insertInto("card_ops").values({ op_key: `card_debt:${debtId}:${tail}`, kind: "charge", ref_id: debtId, status, stripe_id: status === "done" ? `pi_old_${++n}` : null, result: status === "done" ? "{}" : null, payload: JSON.stringify(payload), created_at: at(-ageMs), done_at: status === "done" ? at(-ageMs) : null }).execute();
  };
  it("a waiting charge with an old number (below the old retries) is finished under its own key, not left for ever", async () => {
    const { debtId } = await debt(rider.id, { retries: 2 });
    await op(debtId, "1", "pending", DAY);
    for (const h of [1, 2, 26]) await job(h * H);
    expect([(await debtRow(debtId)).status, [...keysOf(debtId)], fake.totalPaid()]).toEqual(["paid", [`card_debt:${debtId}:1`], 700]);
  });
  it("paid at Stripe 40 days ago and never recorded: recorded as paid, not charged again", async () => {
    const { debtId } = await debt(rider.id);
    await op(debtId, "pay:old", "done", 40 * DAY);
    for (const h of [1, 26]) await job(h * H);
    expect([(await debtRow(debtId)).status, fake.ops("charge").length]).toEqual(["paid", 0]);
  });
  it("no answer for more than a day: ONE alert, still no new charge; closed by itself once it is finished", async () => {
    const { tripId, debtId } = await debt(rider.id);
    loseAnswer(true, 1000);
    await payNow(tripId);
    fake.card.findIntentByOp = async () => {
      throw new Error("stripe outage");
    };
    for (const h of [1, 12, 23]) await job(h * H);
    expect(await stuck(debtId)).toEqual([]);
    for (const h of [25, 40, 60]) await job(h * H);
    expect([await stuck(debtId), fake.totalPaid(), keysOf(debtId).size]).toEqual([[false], 700, 1]);
    fake.card.findIntentByOp = found;
    for (const h of [80, 100, 120]) await job(h * H);
    expect([await stuck(debtId), (await debtRow(debtId)).status, fake.totalPaid()]).toEqual([[true], "paid", 700]);
  });
});
