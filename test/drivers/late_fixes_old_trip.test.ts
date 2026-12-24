import { afterAll, beforeAll, expect, it } from "vitest";
import { bookAndAccept, Sim, type Driver, type Rider } from "../e2e/harness.js";

/**
 * Old-trip race on the server (leading session 10:16, the race N2 found in the driver app): a location batch measured
 * during the driver's PREVIOUS trip that reaches the server only after he accepted a NEW one (a bad connection, the phone
 * sends its queue late) wrote those fixes into the NEW trip's trace (trip_locations). The server ignores the batch's tripId
 * and took every fix up to 10 minutes old. That trace is the admin's trace of the new ride, the ride check's stop window and
 * the automatic arrival's counting fixes. A fix measured before the trip was accepted is never part of its trace; the
 * driver's position itself is still stored as before.
 */
let sim: Sim;
let rider: Rider;
let driver: Driver;
beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  driver = await sim.driver(1);
  sim.driverApps.delete(driver);
});
afterAll(async () => sim?.stop());

it("a late fix measured before the new trip's accept is not written into its trace; a fix after it is", async () => {
  const { tripId } = await bookAndAccept(sim, rider, driver);
  const accepted = (await sim.db.selectFrom("trips").select("accepted_at").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).accepted_at!;
  sim.clock.now = new Date(accepted.getTime() + 20_000);
  const before = new Date(accepted.getTime() - 60_000); // measured on the previous trip, at its drop-off
  const after = new Date(accepted.getTime() + 10_000);
  const res = await driver.post("/driver/location", { tripId: "trp_previous", fixes: [
    { lat: 59.3101, lng: 18.0802, accuracy: 5, measuredAt: before.toISOString() },
    { lat: 59.3301, lng: 18.0702, accuracy: 5, measuredAt: after.toISOString() },
  ] });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const trace = await sim.db.selectFrom("trip_locations").select("measured_at").where("trip_id", "=", tripId).execute();
  const times = trace.map((r) => r.measured_at.getTime());
  expect(times).not.toContain(before.getTime());
  expect(times).toContain(after.getTime());
  // His position is the newest fix, as before.
  const pos = await sim.db.selectFrom("driver_locations").select("measured_at").where("driver_id", "=", driver.id).executeTakeFirstOrThrow();
  expect(pos.measured_at.getTime()).toBe(after.getTime());
});

it("the batch's own tripId decides when it is sent: this trip's batch keeps a fix a 2-min-slow phone dates before the accept; another trip's batch stays out", async () => {
  const rider2 = await sim.rider(1);
  const driver2 = await sim.driver(2);
  sim.driverApps.delete(driver2);
  const { tripId } = await bookAndAccept(sim, rider2, driver2);
  const accepted = (await sim.db.selectFrom("trips").select("accepted_at").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).accepted_at!;
  sim.clock.now = new Date(accepted.getTime() + 30_000);
  const slow = new Date(accepted.getTime() - 90_000); // measured 30 s after the accept by a phone clock 2 min behind
  const other = new Date(accepted.getTime() + 20_000); // a fix of another trip's batch, dated after the accept
  expect((await driver2.post("/driver/location", { tripId, fixes: [{ lat: 59.3301, lng: 18.0702, accuracy: 5, measuredAt: slow.toISOString() }] })).status).toBe(200);
  expect((await driver2.post("/driver/location", { tripId: "trp_previous", fixes: [{ lat: 59.3111, lng: 18.0811, accuracy: 5, measuredAt: other.toISOString() }] })).status).toBe(200);
  const times = (await sim.db.selectFrom("trip_locations").select("measured_at").where("trip_id", "=", tripId).execute()).map((r) => r.measured_at.getTime());
  expect(times).toContain(slow.getTime());
  expect(times).not.toContain(other.getTime());
});
