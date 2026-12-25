import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { askUnexpectedEnd } from "../../src/safety/rideCheckServer.js";
import type { TripRow } from "../../src/db/tripLog.js";
import { bookAndAccept, drive, PLACES, Sim, type Driver, type Rider } from "../e2e/harness.js";

/**
 * The server's ride check and places with no known width (contract.json#sendAge.noWidth: accuracy 0 = unknown, which is
 * wide) or wide places: such a place never says that the car stands still, is off its route or ended far away; the last
 * good place does. What is asked today and is not asked any more is named in its own test below.
 */
let sim: Sim;
let rider: Rider;
let driver: Driver;
const MOVING = { lat: 59.3285, lng: 18.0668 };
const STILL = { lat: 59.32345, lng: 18.0692 };
const AWAY = { lat: 59.36, lng: 17.95 };

beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  driver = await sim.driver(1);
  sim.driverApps.delete(driver);
  await sim.publish(await sim.owner(), "driver_app_config", "Z001", (doc) => ({ ...doc, rideCheck: { ...(doc["rideCheck"] ?? {}), stopMinutes: 2, endFarMeters: 500 } }));
});
afterAll(async () => sim?.stop());
afterEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("driver_id", "=", driver.id).execute();
  await sim.db.deleteFrom("timers").where("kind", "like", "ride_check%").execute();
  await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", driver.id).execute();
  expect(sim.timerErrors).toEqual([]);
});
const pass = (s: number) => {
  sim.clock.now = new Date(sim.clock.now.getTime() + s * 1000);
};
async function send(at: { lat: number; lng: number }, accuracy: number, measuredAt = sim.clock.now): Promise<void> {
  const res = await driver.post("/driver/location", { fixes: [{ ...at, accuracy, measuredAt: measuredAt.toISOString(), ageAtSendMs: sim.clock.now.getTime() - measuredAt.getTime() }] });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  await sim.tick();
}
async function onTrip(): Promise<string> {
  pass(3600);
  await driver.moveTo(PLACES.nearSergels);
  const { tripId } = await bookAndAccept(sim, rider, driver);
  await drive(driver, tripId, "in_trip");
  pass(130);
  await driver.moveTo(MOVING);
  await sim.tick();
  pass(35);
  return tripId;
}
const asked = async (tripId: string) => [...new Set((await sim.db.selectFrom("ride_checks").select("trigger").where("trip_id", "=", tripId).execute()).map((r) => r.trigger))];
const row = async (tripId: string) => (await sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow()) as unknown as TripRow;
const ended = async (tripId: string) => sim.db.transaction().execute(async (trx) => askUnexpectedEnd(trx, await row(tripId), sim.clock.now));

describe("long stop", () => {
  it("one good place, then the car drives on with places of width 0: not a long stop at the good place", async () => {
    const tripId = await onTrip();
    await send(STILL, 5);
    for (let i = 1; i <= 24; i++) {
      pass(10);
      await send({ lat: STILL.lat - i * 0.0003, lng: STILL.lng + i * 0.0001 }, 0);
    }
    expect(await asked(tripId)).toEqual([]);
  });

  it("the same good place sent again and again (5 m wide): still asked, as before", async () => {
    const tripId = await onTrip();
    const at = sim.clock.now;
    for (let i = 0; i <= 18; i++) {
      await send(STILL, 5, at);
      pass(10);
    }
    expect(await asked(tripId)).toEqual(["long_stop"]);
  });

  it("NOT ASKED ANY MORE: a phone that gives width 0 for every place while the car stands still (nothing says where it is)", async () => {
    const tripId = await onTrip();
    for (let i = 0; i <= 18; i++) {
      await send(STILL, 0);
      pass(10);
    }
    expect(await asked(tripId)).toEqual([]);
  });
});

describe("off route", () => {
  it("NOT ASKED ANY MORE: places of width 0 far beside the route; the same places 5 m wide: still asked, as before", async () => {
    const noWidth = await onTrip();
    for (let i = 0; i < 4; i++) {
      await send({ lat: AWAY.lat + i * 0.002, lng: AWAY.lng }, 0);
      pass(20);
    }
    expect(await asked(noWidth)).toEqual([]);
    await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("trip_id", "=", noWidth).execute();
    await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", driver.id).execute();
    const known = await onTrip();
    for (let i = 0; i < 4; i++) {
      await send({ lat: AWAY.lat + i * 0.002, lng: AWAY.lng }, 5);
      pass(20);
    }
    expect(await asked(known)).toEqual(["off_route"]);
  });
});

describe("unexpected end", () => {
  it("the last good place is far, the newest place is wide: asked from the good place, also when the trace has none", async () => {
    const tripId = await onTrip();
    await send(MOVING, 5);
    await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute();
    pass(5);
    await send(PLACES.medborgar, 3000);
    await ended(tripId);
    expect(await asked(tripId)).toEqual(["dropped_far"]);
  });

  it("NOT ASKED ANY MORE: only a place of width 0 is known, far from the drop-off (as with no good place)", async () => {
    const tripId = await onTrip();
    await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute();
    await sim.db.deleteFrom("driver_locations").where("driver_id", "=", driver.id).execute();
    await send(MOVING, 0);
    await ended(tripId);
    expect(await asked(tripId)).toEqual([]);
  });

  it("a good place at the drop-off, then a place of width 0 far away: not asked", async () => {
    const tripId = await onTrip();
    await send(PLACES.medborgar, 5);
    pass(5);
    await send(MOVING, 0);
    await ended(tripId);
    expect(await asked(tripId)).toEqual([]);
  });
});
