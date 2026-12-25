import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setLaterRideCards } from "../../src/payments/cardZone.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * RULE MONEY (contract 0.18.279 cardPayments.laterRides): the server as it starts, no switch set, in a zone that already
 * takes cards: CLOSED for a ride booked for later, for card, Apple Pay and Google Pay. A deploy opens nothing. Then the
 * same calls with it opened (contract 0.18.278). This file must not call setLaterRideCards before the first describe ran.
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

describe("deployed with nothing set, cards on in the zone: closed for a later ride", () => {
  it.each(METHODS)("%s: not at its booking, not at a change of method; nothing held", async (m) => {
    const holds = fake.ops("hold").length;
    const res = await book({ paymentMethod: m, paymentMethodId: pm(m, 0) });
    expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([400, "payment_method_not_available"]);
    const cash = await book({ paymentMethod: "cash" });
    expect(cash.status).toBe(201);
    const trip = await rider.trip(cash.body["tripId"]);
    expect(trip["switchCardHold"], "no hold is offered").toBeUndefined();
    const moved = await rider.send("PATCH", `/trips/${cash.body["tripId"]}`, { expectedVersion: trip["version"], paymentMethod: m, paymentMethodId: pm(m, 0) });
    expect([moved.status, moved.body["reason"]], JSON.stringify(moved.body)).toEqual([400, "payment_method_not_available"]);
    expect(fake.ops("hold")).toHaveLength(holds);
  });

  it.each(METHODS)("%s: a ride now still takes it", async (m) => {
    await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: null }).where("ended_at", "is", null).execute();
    const q = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0];
    const res = await rider.post("/trips", { quoteId: q.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: m, paymentMethodId: pm(m, 9) });
    expect([res.status, res.body["paymentMethod"]], JSON.stringify(res.body)).toEqual([201, m]);
  });
});

describe("opened", () => {
  beforeAll(() => setLaterRideCards(true));
  afterAll(() => setLaterRideCards(false));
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
});
