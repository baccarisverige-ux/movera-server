import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardOnReceipt, cardStillToCharge } from "../../src/payments/cardOnReceipt.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * F22 (ANSWERS-F 18:57), row L-INVOICE-HELD-FOREVER.
 *   5A: a card ride with nothing held whose card part was not charged in its 7 days (Stripe off or silent): at the edge
 *       the card job makes the card part an open card debt, also while Stripe is off. Never twice, never over a refund,
 *       never when the ride already has a debt (paid, waived, written off).
 *   4A: one alert per ride whose card is still held more than one hour after its end; solved by itself once the ride is
 *       settled; never twice for one ride.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
const MIN = 60_000;
const DAY = 86_400_000;
const TITLE = "A ride's card payment is not finished";
const trip = (id: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const debts = (id: string) => sim.db.selectFrom("rider_card_debts").select(["amount_minor", "status"]).where("trip_id", "=", id).execute();
const alerts = (id: string) => sim.db.selectFrom("card_alerts").select(["alert_key", "title", "solved_at"]).where("trip_id", "=", id).where("alert_key", "like", "card_held_late:%").execute();
const at = (base: Date, ms: number) => new Date(base.getTime() + ms);

/** A paid card ride with nothing held: 100 kr, 70 kr credit, 30 kr on the card. */
async function bareRide(): Promise<{ id: string; end: Date }> {
  const id = (await rider.book()).tripId;
  const end = sim.clock.now;
  await sim.db.updateTable("trips").set({ status: "completed", ended_at: end, payment_status: "captured", payment_method: "card", payment_method_id: `pm_card__${rider.id}`, fare_minor: 10_000, wallet_applied_minor: 7_000 }).where("trip_id", "=", id).execute();
  return { id, end };
}
/** A paid card ride whose card is held (30 kr), not settled yet. */
async function heldRide(): Promise<{ id: string; end: Date }> {
  const id = (await rider.book()).tripId;
  const end = sim.clock.now;
  const pm = `pm_card__${rider.id}`;
  const pi = (await fake.card.hold({ amountMinor: 3_000, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: pm, metadata: { purpose: "ride_fare", tripId: id }, idempotencyKey: `t:${id}` })).id;
  await sim.db.updateTable("trips").set({ status: "completed", ended_at: end, payment_status: "captured", payment_method: "card", payment_method_id: pm, fare_minor: 3_000, wallet_applied_minor: 0, payment_intent_id: pi, hold_amount_minor: 3_000, hold_expires_at: at(end, 5 * DAY), card_state: "held" }).where("trip_id", "=", id).execute();
  return { id, end };
}
/** Stripe off: the card job runs each day of the window and once after the edge. */
async function stripeOffPast7Days(end: Date) {
  setCardStripe(null);
  for (let day = 0; day <= 7; day++) await cardSweep(sim.db, at(end, day * DAY));
  await cardSweep(sim.db, at(end, 7 * DAY + 2 * MIN));
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, cardDebtRetry: { enabled: true, triesPerDay: 1, maxTries: 8 } }));
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  // Each test has its own ride: the rides of the tests before leave the card job (cash) and their debts are set aside.
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  await sim.db.updateTable("trips").set({ card_state: null, payment_method: "cash" }).where("payment_method", "=", "card").execute();
  await sim.db.updateTable("rider_card_debts").set({ status: "waived" }).where("status", "in", ["open", "next_payment"]).execute();
  await sim.db.deleteFrom("card_job_failures").execute();
  await sql`UPDATE schema_migrations SET applied_at = ${at(sim.clock.now, -30 * DAY)} WHERE name = '0221_no_hold_charge_from.sql'`.execute(sim.db);
});

describe("5A: at the 7-day edge the unpaid card part becomes an open card debt", () => {
  it("Stripe off for 8 days: an open debt of 30 kr, the receipt says open 30 kr; Stripe back: charged once, paid", async () => {
    const { id, end } = await bareRide();
    await stripeOffPast7Days(end);
    expect(await debts(id), "the debt is made while Stripe is off").toEqual([{ amount_minor: "3000", status: "open" }]);
    const t = await trip(id);
    expect(await cardOnReceipt(sim.db, t)).toEqual({ part: 3_000, paid: 0, open: 3_000 });
    expect(await cardStillToCharge(sim.db, t, at(end, 7 * DAY + 3 * MIN))).toBe(false);
    setCardStripe(fake.api);
    for (let day = 8; day <= 12; day++) await cardSweep(sim.db, at(end, day * DAY + 2 * MIN));
    expect(fake.totalPaid(), "the card is charged once").toBe(3_000);
    expect(await debts(id)).toEqual([{ amount_minor: "3000", status: "paid" }]);
  });

  it("never twice: the job runs many times after the edge, one debt", async () => {
    const { id, end } = await bareRide();
    await stripeOffPast7Days(end);
    for (let h = 1; h <= 5; h++) await cardSweep(sim.db, at(end, 7 * DAY + h * 3_600_000));
    expect(await debts(id)).toEqual([{ amount_minor: "3000", status: "open" }]);
  });

  it("charged in its window (Stripe on): no debt at the edge", async () => {
    const { id, end } = await bareRide();
    await cardSweep(sim.db, at(end, MIN));
    expect(fake.totalPaid()).toBe(3_000);
    setCardStripe(null);
    await cardSweep(sim.db, at(end, 7 * DAY + 2 * MIN));
    expect(await debts(id)).toEqual([]);
  });

  it("the ride was refunded in full before the edge: no debt", async () => {
    const { id, end } = await bareRide();
    await sim.db.updateTable("trips").set({ refunded_minor: 10_000, payment_status: "refunded" }).where("trip_id", "=", id).execute();
    await stripeOffPast7Days(end);
    expect(await debts(id)).toEqual([]);
  });

  it("a part refund: the debt is the card part less the refund", async () => {
    const { id, end } = await bareRide();
    await sim.db.updateTable("trips").set({ refunded_minor: 1_000, payment_status: "partially_refunded" }).where("trip_id", "=", id).execute();
    await stripeOffPast7Days(end);
    expect(await debts(id)).toEqual([{ amount_minor: "2000", status: "open" }]);
  });

  it.each(["written_off", "waived", "paid"] as const)("the ride already has a debt (%s): nothing new, nothing changed", async (status) => {
    const { id, end } = await bareRide();
    await sim.db.insertInto("rider_card_debts").values({ debt_id: `cdb_${id}`, rider_id: rider.id, trip_id: id, currency: "SEK", amount_minor: 3_000, payment_method_id: `pm_card__${rider.id}`, retries: 0, next_retry_at: null, status, created_at: end, paid_at: null }).execute();
    await stripeOffPast7Days(end);
    expect(await debts(id)).toEqual([{ amount_minor: "3000", status }]);
  });
});

describe("5A and a refund AFTER the debt (STOP, rule 7: the repair is in src/admin/trips.ts, not in the order)", () => {
  // Measured with 5A built: rows 30 card + 70 credit, the card refund is never sent (nothing was charged), and the 70 kr
  // credit pays the 30 kr debt (paid_by credit): the rider gets 40 kr back for a full refund. Without 5A the refund room
  // is 70 kr (the card part never came in) and she gets 70 kr. Expected to fail until a choice is built.
  it.fails("L-INVOICE-HELD-FOREVER 5A refund: a full refund after the debt gives back the 70 kr credit, the debt is not paid with it, the card is never charged (expected to fail)", async () => {
    const wallet = async () => Number((await sim.db.selectFrom("rider_wallets").select("balance_minor").where("rider_id", "=", rider.id).where("currency", "=", "SEK").executeTakeFirst())?.balance_minor ?? 0);
    const before = await wallet();
    const { id, end } = await bareRide();
    await stripeOffPast7Days(end);
    expect(await debts(id), "setup: the 5A debt").toEqual([{ amount_minor: "3000", status: "open" }]);
    const refund = await owner.post(`/admin/trips/${id}/refund`, { amount: { amountMinor: 10_000, currency: "SEK" }, reason: "test refund", expectedVersion: (await owner.trip(id))["version"] });
    expect(refund.status).toBe(201);
    setCardStripe(fake.api);
    for (let day = 8; day <= 10; day++) await cardSweep(sim.db, at(end, day * DAY + 2 * MIN));
    expect({ walletGain: (await wallet()) - before, charged: fake.totalPaid(), debtPaidByCredit: (await sim.db.selectFrom("rider_card_debts").select("paid_by").where("trip_id", "=", id).executeTakeFirstOrThrow()).paid_by === "credit" })
      .toEqual({ walletGain: 7_000, charged: 0, debtPaidByCredit: false });
  });
});

describe("4A: one alert per ride whose card is still held more than one hour after its end", () => {
  it("Stripe off: no alert at 59 minutes; one alert after an hour, never twice; Stripe back, settled: solved by itself", async () => {
    const { id, end } = await heldRide();
    setCardStripe(null);
    await cardSweep(sim.db, at(end, 59 * MIN));
    expect(await alerts(id), "not before one hour").toEqual([]);
    for (const m of [61, 90, 180]) await cardSweep(sim.db, at(end, m * MIN));
    expect(await alerts(id)).toEqual([{ alert_key: `card_held_late:${id}`, title: TITLE, solved_at: null }]);
    setCardStripe(fake.api);
    await cardSweep(sim.db, at(end, 200 * MIN));
    expect((await trip(id)).card_state, "setup: settled").not.toBe("held");
    expect((await alerts(id)).map((a) => a.solved_at !== null), "solved by itself").toEqual([true]);
    await cardSweep(sim.db, at(end, 300 * MIN));
    expect(await alerts(id), "never a second alert for the ride").toHaveLength(1);
  });

  it("Stripe on and the ride settles at once: no alert", async () => {
    const { id, end } = await heldRide();
    await cardSweep(sim.db, at(end, MIN));
    await cardSweep(sim.db, at(end, 120 * MIN));
    expect(await alerts(id)).toEqual([]);
  });
});
