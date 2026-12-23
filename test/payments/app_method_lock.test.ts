import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { APP_METHODS } from "../../src/payments/appMethods.js";
import { bookAndAccept, PLACES, Sim, type Driver, type Rider } from "../e2e/harness.js";

/**
 * F's finding (2026-12-23): the lock "a ride paid in the app never goes back to pay in the car" checked the card methods
 * only, so a ride paid with Klarna, Revolut Pay or Link (off today, K2) could be switched to cash or to payExtraInCar.
 * They are locked like card. The methods cannot be booked today, so the ride is made one in the database.
 */
let sim: Sim;
let rider: Rider;
let driver: Driver;
beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
});
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_admin", "cancelled_by_rider", "cancelled_by_driver", "no_show", "expired", "failed"]).execute();
  await sim.db.deleteFrom("offers").execute();
  await sim.db.updateTable("drivers").set({ online_status: "online", last_free_at: sim.clock.now }).execute();
});
afterAll(async () => {
  await sim.stop();
});

async function appRide(method: string): Promise<string> {
  await driver.moveTo(PLACES.nearSergels);
  const { tripId } = await bookAndAccept(sim, rider, driver);
  await sim.db.updateTable("trips").set({ payment_method: method }).where("trip_id", "=", tripId).execute();
  return tripId;
}
const methodOf = async (tripId: string) => (await sim.db.selectFrom("trips").select("payment_method").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).payment_method;

describe("an app-method ride is locked like a card ride", () => {
  it("setup: the three methods", () => expect([...APP_METHODS].sort()).toEqual(["klarna", "link", "revolut_pay"]));
  for (const method of ["klarna", "revolut_pay", "link"]) {
    it(`${method} -> cash: 400 payment_method_locked, the ride keeps ${method}`, async () => {
      const tripId = await appRide(method);
      const res = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.trip(tripId))["version"], paymentMethod: "cash" });
      expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([400, "payment_method_locked"]);
      expect(await methodOf(tripId)).toBe(method);
    });
    it(`${method} -> payExtraInCar: 400 payment_method_locked`, async () => {
      const tripId = await appRide(method);
      const res = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.trip(tripId))["version"], payExtraInCar: true });
      expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([400, "payment_method_locked"]);
      expect(await methodOf(tripId)).toBe(method);
    });
  }
  it("holds: a ride paid in the car stays free to stay cash (same method: 200)", async () => {
    const tripId = await appRide("cash");
    const res = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.trip(tripId))["version"], paymentMethod: "cash" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
});
