import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { POSITION_FRESH_SECONDS } from "../../src/drivers/fixAge.js";
import { PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Owner 26 Dec ~21:11 and ~21:25 UTC (Rules decisions/session-2026-12-26-account2-answers.md:15, :17): a driver whose phone
 * finds only rough places (wider than 100 m) for more than 300 s keeps getting offers, and the offer's distance and pickup
 * pay come from his newest rough place, as before row 10. This file: the admin's ways to offer (the nearby list and assign).
 */
let sim: Sim;
let rider: Rider;
let driver: Driver;
let admin: Admin;
const SOUTH_1KM = { lat: PLACES.sergels.lat - 0.009, lng: PLACES.sergels.lng };

beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  sim.driverApps.delete(driver);
  admin = await sim.owner();
});
afterAll(async () => sim?.stop());

const pass = (s: number) => {
  sim.clock.now = new Date(sim.clock.now.getTime() + s * 1000);
};

describe("a driver with only rough places for longer than 300 s, as the admin offers", () => {
  it("is in the nearby list with the distance from his newest rough place, and an assign reaches him from there", async () => {
    for (let s = 0; s <= POSITION_FRESH_SECONDS; s += 20) {
      pass(20);
      const res = await driver.post("/driver/location", { fixes: [{ ...SOUTH_1KM, accuracy: 150, measuredAt: sim.clock.now.toISOString(), ageAtSendMs: 0 }] });
      expect(res.status).toBe(200);
    }
    const { tripId } = await rider.book();
    await sim.tick();
    const auto = await driver.offerFor(tripId);
    if (auto) expect((await driver.decline(auto)).status).toBe(200);

    const near = await admin.get(`/admin/trips/${tripId}/nearby-drivers?scope=zone`);
    expect(near.status, JSON.stringify(near.body)).toBe(200);
    const mine = (near.body.items as Json[]).find((d) => d["driverId"] === driver.id);
    expect(mine?.["distanceMeters"]).toBeGreaterThan(900);

    const trip = (await admin.get(`/admin/trips/${tripId}`)).body;
    const sent = await admin.post(`/admin/trips/${tripId}/assign`, { expectedVersion: trip["version"], driverId: driver.id });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const offer = await sim.db.selectFrom("offers").select(["pickup_meters", "status"]).where("trip_id", "=", tripId).where("driver_id", "=", driver.id).where("status", "=", "open").executeTakeFirst();
    expect(Number(offer?.pickup_meters)).toBeGreaterThan(900);
  });
});
