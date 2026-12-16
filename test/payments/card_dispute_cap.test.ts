import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleCardEvent } from "../../src/payments/cardEvents.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Driver, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * Fable security M10 (2026-12-15, plan step 9): a refund "taken from the driver" and then a lost dispute on the same ride
 * took his share twice (the dispute share was capped by his earnings only, not by what he still had). Now the lost
 * dispute's share is capped by what he still has on the trip: the total taken never exceeds his earnings there.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const db = () => sim.database.db;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });

/** An ended card ride: fare 300 kr, the driver's earnings 240 kr, captured. */
async function cardRide(): Promise<{ tripId: string; pi: string }> {
  await db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  const tripId = (await rider.book()).tripId;
  const pi = `pi_cap_${tripId}`;
  await db().updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, driver_id: driver.id, payment_method: "card", payment_status: "captured", fare_minor: 30000, wallet_applied_minor: 0, driver_earnings_minor: 24000, payment_intent_id: pi, card_state: "captured", card_captured_minor: 30000 }).where("trip_id", "=", tripId).execute();
  return { tripId, pi };
}
async function refundFromDriver(tripId: string, amountMinor: number) {
  const version = (await owner.trip(tripId))["version"];
  const res = await owner.post(`/admin/trips/${tripId}/refund`, { amount: sek(amountMinor), reason: "refund taken from the driver", fromDriver: true, expectedVersion: version });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}
async function loseDispute(pi: string, id: string, amountMinor: number) {
  const dispute = { id, amount: amountMinor, currency: "sek", payment_intent: pi };
  await db().transaction().execute((trx) => handleCardEvent(trx, { type: "charge.dispute.created", data: { object: { ...dispute, status: "needs_response" } } }, sim.clock.now));
  await db().transaction().execute((trx) => handleCardEvent(trx, { type: "charge.dispute.closed", data: { object: { ...dispute, status: "lost" } } }, sim.clock.now));
}
const takenFrom = async (tripId: string) => -(await db().selectFrom("earnings_entries").select("amount_minor").where("trip_id", "=", tripId).where("kind", "=", "adjustment").execute()).reduce((sum, e) => sum + Number(e.amount_minor), 0);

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
beforeEach(() => {
  fake.reset();
  setCardStripe(fake.api);
});

describe("M10: a lost dispute never takes more than the driver still has on the ride", () => {
  it("full refund taken from the driver (240 kr), then the whole ride disputed and lost: nothing more is taken", async () => {
    const { tripId, pi } = await cardRide();
    await refundFromDriver(tripId, 30000);
    expect(await takenFrom(tripId)).toBe(24000);
    await loseDispute(pi, `dp_cap_full_${tripId}`, 30000);
    expect(await takenFrom(tripId)).toBe(24000);
    expect((await db().selectFrom("card_disputes").select("clawed_back_minor").where("dispute_id", "=", `dp_cap_full_${tripId}`).executeTakeFirstOrThrow()).clawed_back_minor).toBe("0");
  });
  it("half refunded from the driver (120 kr), then the whole ride lost: only the 120 kr he still has is taken (240 kr in all)", async () => {
    const { tripId, pi } = await cardRide();
    await refundFromDriver(tripId, 15000);
    expect(await takenFrom(tripId)).toBe(12000);
    await loseDispute(pi, `dp_cap_half_${tripId}`, 30000);
    expect(await takenFrom(tripId)).toBe(24000);
  });
  it("no refund before: a lost dispute of 30 kr takes his 24 kr share as before", async () => {
    const { tripId, pi } = await cardRide();
    await loseDispute(pi, `dp_cap_none_${tripId}`, 3000);
    expect(await takenFrom(tripId)).toBe(2400);
  });
});
