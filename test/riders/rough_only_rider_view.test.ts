import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { POSITION_FRESH_SECONDS } from "../../src/drivers/fixAge.js";
import { PLACES, Sim, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Owner 26 Dec ~21:11 and ~21:25 UTC (Rules decisions/session-2026-12-26-account2-answers.md:15, :17): "No, still give offers"
 * and "Newest rough place, as today". Fable round 10, order O1: the rider's readers follow the same rule, so a driver whose
 * phone finds only rough places (wider than 100 m) for more than 300 s shows on the rider's map and counts for the pickup
 * ETA from his newest rough place, as on main today (src/riders/nearby.ts freeCarsAround, src/trips/upgrade.ts freeDriverRows).
 */
let sim: Sim;
let rider: Rider;
let driver: Driver;
const SOUTH_1KM = { lat: PLACES.sergels.lat - 0.009, lng: PLACES.sergels.lng };

const pass = (s: number) => {
  sim.clock.now = new Date(sim.clock.now.getTime() + s * 1000);
};

beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  sim.driverApps.delete(driver);
  for (let s = 0; s <= POSITION_FRESH_SECONDS; s += 20) {
    pass(20);
    const res = await driver.post("/driver/location", { fixes: [{ ...SOUTH_1KM, accuracy: 150, measuredAt: sim.clock.now.toISOString(), ageAtSendMs: 0 }] });
    expect(res.status).toBe(200);
  }
});
afterAll(async () => sim?.stop());

describe("a driver with only rough places for longer than 300 s, as the rider sees him", () => {
  it("shows on the rider's map near his newest rough place", async () => {
    const map = await rider.get(`/rider/nearby-vehicles?lat=${SOUTH_1KM.lat}&lng=${SOUTH_1KM.lng}`);
    expect(map.status, JSON.stringify(map.body)).toBe(200);
    expect((map.body["items"] as Json[]).length).toBeGreaterThan(0);
  });

  it("counts for the rider's pickup ETA from his newest rough place", async () => {

    const eta = await rider.get(`/rider/pickup-eta?lat=${SOUTH_1KM.lat}&lng=${SOUTH_1KM.lng}`);
    expect(eta.status, JSON.stringify(eta.body)).toBe(200);
    const counted = (eta.body["categories"] as Json[]).filter((c) => typeof c["etaSeconds"] === "number");
    expect(counted.length).toBeGreaterThan(0);
  });
});
