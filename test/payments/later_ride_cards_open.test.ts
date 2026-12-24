import { afterAll, beforeAll, expect, it } from "vitest";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * Owner 2026-12-24 22:50 UTC (contract 0.18.278 cardPayments.laterRides: OPEN): the server as it starts, no test switch set.
 * A ride booked for later takes card, Apple Pay and Google Pay as a ride now, at its booking and at a change of method.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
const METHODS = ["card", "apple_pay", "google_pay"] as const;
beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  await sim.publish(await sim.owner(), "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", ...METHODS], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});

const pm = (m: (typeof METHODS)[number], n: number) => (m === "card" ? `pm_card__${rider.id}` : `pm_unattached_${m === "apple_pay" ? "apple" : "google"}_open${n}`);
async function book(more: Record<string, unknown>) {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: null }).where("ended_at", "is", null).execute();
  const scheduledAt = new Date(sim.clock.now.getTime() + 72 * 3_600_000).toISOString();
  const q = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt })).body["quotes"][0];
  return rider.post("/trips", { quoteId: q.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt, ...more });
}

it.each(METHODS)("%s: booked for later and held; a later ride paid in the car can be moved to it", async (m) => {
  const res = await book({ paymentMethod: m, paymentMethodId: pm(m, 1) });
  expect([res.status, res.body["paymentMethod"]], JSON.stringify(res.body)).toEqual([201, m]);
  const cash = await book({ paymentMethod: "cash" });
  const trip = await rider.trip(cash.body["tripId"]);
  expect(trip["switchCardHold"]).toBeDefined();
  const moved = await rider.send("PATCH", `/trips/${cash.body["tripId"]}`, { expectedVersion: trip["version"], paymentMethod: m, paymentMethodId: pm(m, 2) });
  expect([moved.status, moved.body["paymentMethod"]], JSON.stringify(moved.body)).toEqual([200, m]);
});

it.each(["klarna", "revolut_pay", "link"])("%s stays closed for a later ride", async (m) => {
  const res = await book({ paymentMethod: m });
  expect(res.status).toBe(400);
});
