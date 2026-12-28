import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * FOLLOWING-A-PLAN point 5, B2: a ride cancelled for free whose card / Apple Pay hold was given back kept the payment
 * word "authorized" (trips.payment_status). contract.json#cardPayments / PaymentStatus: authorized only "while the card
 * is held"; once the hold is released nothing is held, so paymentStatus is empty (as after decision 122's move).
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  owner = await sim.owner();
  await sim.driver(0, PLACES.nearSergels);
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
});
beforeEach(() => {
  fake.reset();
  setCardStripe(fake.api);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});

describe("B2: a cancelled ride does not keep 'authorized'", () => {
  it.each([
    ["card", { paymentMethodId: "" }],
    ["apple_pay", { paymentMethodId: "pm_apple_pay_1", walletAgreement: { version: 1, accepted: true } }],
  ] as const)("%s: booked (authorized), cancelled for free, the hold given back: paymentStatus empty for the rider and the admin", async (method, more) => {
    const quote = ((await rider.quote({ categoryIds: ["economy"] })).body["quotes"] as Json[])[0]!;
    const pay = method === "card" ? { paymentMethodId: `pm_card__${rider.id}` } : more;
    const booked = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: method, ...pay });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const id = booked.body["tripId"] as string;
    expect((await rider.trip(id))["paymentStatus"], "setup: held").toBe("authorized");
    const cancel = await rider.post(`/trips/${id}/cancel`, { expectedVersion: (await rider.trip(id))["version"], reasonCode: "plans_changed" });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    await cardSweep(sim.database.db, sim.clock.now);
    const row = await sim.database.db.selectFrom("trips").select(["card_state", "status"]).where("trip_id", "=", id).executeTakeFirstOrThrow();
    expect([row.status, row.card_state], "setup: cancelled, the hold given back").toEqual(["cancelled_by_rider", "released"]);
    expect((await rider.trip(id))["paymentStatus"] ?? null, "the rider's read").toBeNull();
    expect((await owner.trip(id))["paymentStatus"] ?? null, "the admin's read").toBeNull();
  });
});
