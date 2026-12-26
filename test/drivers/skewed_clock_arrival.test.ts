import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { bookAndAccept, drive, PLACES, Sim, type Driver, type Rider } from "../e2e/harness.js";

/**
 * Release session 12:04 (test only, never alone to main): a phone whose clock is 2 minutes SLOW or FAST drives into the
 * arrive radius. Does the automatic arrival fire, and does the waiting time start right? A correct phone is the control.
 * Then the driver taps Arrive himself (the app sends its position with the step). LOC-9 (contract v0.18.267 sendAge): the
 * app sends each position's age at sending (a stopwatch); the server places it on its own clock (received - ageAtSendMs).
 */
let sim: Sim;
let rider: Rider;
beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
});
afterAll(async () => sim?.stop());
afterEach(async () => {
  await sim.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now }).where("status", "not in", ["completed", "cancelled"]).execute();
  await sim.db.updateTable("drivers").set({ online_status: "offline" }).execute();
});
const pass = (ms: number) => (sim.clock.now = new Date(sim.clock.now.getTime() + ms));
/** A fix from an app with v0.18.267 (contract.json#sendAge): measuredAt by the phone's (skewed) date, ageAtSendMs by its stopwatch. */
const fix = (at: { lat: number; lng: number }, skewMs: number, ageAtSendMs = 0) => ({ lat: at.lat, lng: at.lng, accuracy: 5, measuredAt: new Date(sim.clock.now.getTime() - ageAtSendMs + skewMs).toISOString(), ageAtSendMs });

async function onTheWay(index: 0 | 1 | 2): Promise<{ driver: Driver; tripId: string }> {
  const driver = await sim.driver(index);
  sim.driverApps.delete(driver);
  pass(120_000);
  await driver.goOnline(PLACES.nearSergels);
  const { tripId } = await bookAndAccept(sim, rider, driver);
  await drive(driver, tripId, "driver_to_pickup");
  return { driver, tripId };
}
const row = (tripId: string) => sim.db.selectFrom("trips").select(["status", "arrived_at", "waiting"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();

for (const [name, skew, index] of [["correct", 0, 0], ["2 min SLOW", -120_000, 1], ["2 min FAST", 120_000, 2]] as const) {
  describe(`a phone ${name}`, () => {
    it("drives into the arrive radius and stands there: the automatic arrival fires; waiting starts at the true arrival", async () => {
      const { driver, tripId } = await onTheWay(index);
      const there = new Date(sim.clock.now.getTime() + 6_000);
      for (let i = 0; i < 4; i++) {
        pass(6_000);
        expect((await driver.post("/driver/location", { fixes: [fix(PLACES.sergels, skew)] })).status).toBe(200);
        await sim.tick();
      }
      const t = await row(tripId);
      expect(t.status).toBe("arrived");
      // The arrival moment is on the server's clock, within the stand-still confirm window of the true arrival.
      expect(Math.abs(t.arrived_at!.getTime() - there.getTime())).toBeLessThanOrEqual(15_000);
      const waiting = t.waiting as { arrivedAt: string; freeUntil: string };
      expect(Math.abs(Date.parse(waiting.arrivedAt) - there.getTime())).toBeLessThanOrEqual(15_000);
    });

    it("taps Arrive at the pickup (the step carries the phone's position): the arrival is taken; waiting starts now", async () => {
      const { driver, tripId } = await onTheWay(index);
      pass(5_000);
      await driver.post("/driver/location", { fixes: [fix(PLACES.sergels, skew)] });
      pass(2_000);
      const t0 = await driver.trip(tripId);
      const res = await driver.post(`/trips/${tripId}/arrive`, { expectedVersion: t0["version"], location: fix(PLACES.sergels, skew) });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const t = await row(tripId);
      expect(t.status).toBe("arrived");
      expect(Math.abs(t.arrived_at!.getTime() - sim.clock.now.getTime())).toBeLessThanOrEqual(1_000);
    });
  });
}

describe("LOC-9 stored place: heard_at and wide (contract.json#sendAge)", () => {
  it("heard_at = received - ageAtSendMs; wide over 100 m; an old app (no age) leaves heard_at empty; a negative age is 400", async () => {
    const { driver } = await onTheWay(0);
    pass(5_000);
    expect((await driver.post("/driver/location", { fixes: [{ ...fix(PLACES.sergels, -120_000, 3_000), accuracy: 150 }] })).status).toBe(200);
    let stored = await sim.db.selectFrom("driver_locations").select(["heard_at", "wide", "received_at"]).where("driver_id", "=", driver.id).executeTakeFirstOrThrow();
    expect(stored.heard_at!.getTime()).toBe(stored.received_at.getTime() - 3_000);
    expect(stored.wide).toBe(true);
    pass(5_000);
    expect((await driver.post("/driver/location", { fixes: [{ lat: 59.3326, lng: 18.0649, accuracy: 8, measuredAt: sim.clock.now.toISOString() }] })).status).toBe(200);
    stored = await sim.db.selectFrom("driver_locations").select(["heard_at", "wide", "received_at"]).where("driver_id", "=", driver.id).executeTakeFirstOrThrow();
    expect(stored.heard_at).toBeNull();
    expect(stored.wide).toBe(false);
    const bad = await driver.post("/driver/location", { fixes: [{ ...fix(PLACES.sergels, 0), ageAtSendMs: -1 }] });
    expect(bad.status).toBe(400);
  });
});

describe("v0.18.269 sendAge.noWidth: accuracy 0 is unknown, which is wide", () => {
  it("a position with accuracy 0 is stored as wide and never confirms an automatic arrival", async () => {
    const { driver, tripId } = await onTheWay(1);
    for (let i = 0; i < 4; i++) {
      pass(6_000);
      expect((await driver.post("/driver/location", { fixes: [{ ...fix(PLACES.sergels, 0), accuracy: 0 }] })).status).toBe(200);
      await sim.tick();
    }
    const stored = await sim.db.selectFrom("driver_locations").select(["wide", "accuracy"]).where("driver_id", "=", driver.id).executeTakeFirstOrThrow();
    expect(stored).toEqual({ wide: true, accuracy: 0 });
    expect((await row(tripId)).status).toBe("driver_to_pickup");
  });
});
