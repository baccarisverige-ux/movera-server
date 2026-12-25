import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * F22 (ANSWERS-F 18:57), row L-INVOICE-HELD-FOREVER (5A is on its own branch, stopped: see REPORT-F).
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
const alerts = (id: string) => sim.db.selectFrom("card_alerts").select(["alert_key", "title", "solved_at"]).where("trip_id", "=", id).where("alert_key", "like", "card_held_late:%").execute();
const at = (base: Date, ms: number) => new Date(base.getTime() + ms);

/** A paid card ride whose card is held (30 kr), not settled yet. */
async function heldRide(): Promise<{ id: string; end: Date }> {
  const id = (await rider.book()).tripId;
  const end = sim.clock.now;
  const pm = `pm_card__${rider.id}`;
  const pi = (await fake.card.hold({ amountMinor: 3_000, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: pm, metadata: { purpose: "ride_fare", tripId: id }, idempotencyKey: `t:${id}` })).id;
  await sim.db.updateTable("trips").set({ status: "completed", ended_at: end, payment_status: "captured", payment_method: "card", payment_method_id: pm, fare_minor: 3_000, wallet_applied_minor: 0, payment_intent_id: pi, hold_amount_minor: 3_000, hold_expires_at: at(end, 5 * DAY), card_state: "held" }).where("trip_id", "=", id).execute();
  return { id, end };
}
beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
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
