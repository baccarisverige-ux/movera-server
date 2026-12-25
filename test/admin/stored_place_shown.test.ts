import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { etaMovedInside } from "../../src/trips/etaNow.js";
import type { TripRow } from "../../src/db/tripLog.js";
import { bookAndAccept, drive, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * LOC-5 where the stored place is shown (contract.json#sendAge.width / noWidth): a driver of whom only wide places were
 * heard has no position (the field is missing, as before his first position), and a good place is shown with its own width,
 * never with the width of a wide one heard later. A place of width 0 draws no line and is not where an ETA was worked out.
 */
let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const FAR = { lat: PLACES.sergels.lat + 0.08, lng: PLACES.sergels.lng };

beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  sim.driverApps.delete(driver);
  owner = await sim.owner();
});
afterAll(async () => sim?.stop());
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "!=", "completed").execute();
  pass(400);
  await sim.db.updateTable("drivers").set({ online_status: "online", last_free_at: sim.clock.now }).where("driver_id", "=", driver.id).execute();
  await send(PLACES.nearSergels, 5);
});
const pass = (s: number) => {
  sim.clock.now = new Date(sim.clock.now.getTime() + s * 1000);
};
async function send(at: { lat: number; lng: number }, accuracy: number): Promise<Json> {
  const res = await driver.post("/driver/location", { fixes: [{ ...at, accuracy, measuredAt: sim.clock.now.toISOString(), ageAtSendMs: 0 }] });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}
async function onlyWide(at: { lat: number; lng: number } = FAR): Promise<void> {
  await sim.db.deleteFrom("driver_locations").where("driver_id", "=", driver.id).execute();
  await send(at, 3000);
}
const get = async (path: string): Promise<Json> => {
  const res = await owner.get(path);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};
const listed = async (tripId: string) => ((await get("/admin/trips?limit=50")).items as Json[]).find((t) => t["tripId"] === tripId)!;
const live = async (query = "") => ((await get(`/admin/live/drivers${query}`)).items as Json[]).find((d) => d["driverId"] === driver.id);
const width = { lat: expect.closeTo(PLACES.nearSergels.lat, 5) as number, accuracy: 5 };

describe("only wide places were ever heard: no position is shown", () => {
  it("the admin's trip list (as the trip page): no driverLocation", async () => {
    const { tripId } = await bookAndAccept(sim, rider, driver);
    await onlyWide();
    expect(await listed(tripId)).not.toHaveProperty("driverLocation");
    expect(await get(`/admin/trips/${tripId}`)).not.toHaveProperty("driverLocation");
  });

  it("the admin's live drivers: no location, stale, and not in the map box around the wide place", async () => {
    await onlyWide();
    const row = (await live())!;
    expect(row).not.toHaveProperty("location");
    expect(row).toMatchObject({ stale: true, lastFixAt: sim.clock.now.toISOString() });
    expect(await live(`?minLat=${FAR.lat - 0.01}&minLng=${FAR.lng - 0.01}&maxLat=${FAR.lat + 0.01}&maxLng=${FAR.lng + 0.01}`)).toBeUndefined();
  });

  it("the admin's driver page: no location", async () => {
    await onlyWide();
    expect(await get(`/admin/drivers/${driver.id}`)).not.toHaveProperty("location");
  });

  it("the driver is not told that he is outside his area", async () => {
    await onlyWide(PLACES.atSea);
    const me = await driver.get("/driver/profile");
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    expect(me.body).not.toHaveProperty("outsideArea");
  });
});

describe("a good place, then a wide one: the good place with its own width", () => {
  beforeEach(async () => {
    pass(5);
  });
  it("the trip list, the live drivers, the driver page and the nearby drivers", async () => {
    const other = await rider.book();
    await send(FAR, 3000);
    const near = ((await get(`/admin/trips/${other.tripId}/nearby-drivers?scope=radius&radiusKm=5`)).items as Json[]).find((d) => d["driverId"] === driver.id)!;
    expect(near["location"]).toMatchObject(width);
    expect((await live())!["location"]).toMatchObject(width);
    expect((await get(`/admin/drivers/${driver.id}`))["location"]).toMatchObject(width);
    await sim.db.updateTable("trips").set({ driver_id: driver.id, status: "accepted" }).where("trip_id", "=", other.tripId).execute();
    expect((await listed(other.tripId))["driverLocation"]).toMatchObject(width);
  });
});

describe("a trip's places of width 0 or a wide one", () => {
  it("the line of an ended trip has no place of width 0 in it", async () => {
    const { tripId } = await bookAndAccept(sim, rider, driver);
    await drive(driver, tripId, "in_trip");
    pass(20);
    await send(PLACES.sergels, 5);
    pass(20);
    await send({ lat: 59.33, lng: 18.0675 }, 0);
    pass(20);
    await send({ lat: 59.327, lng: 18.067 }, 5);
    await sim.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now }).where("trip_id", "=", tripId).execute();
    const path = await rider.get(`/trips/${tripId}/path`);
    expect(path.status, JSON.stringify(path.body)).toBe(200);
    expect(path.body["source"]).toBe("driven");
    const points = path.body["points"] as { lat: number; lng: number }[];
    expect(points.some((p) => p.lat === 59.327)).toBe(true);
    expect(points.some((p) => p.lng === 18.0675)).toBe(false);
  });

  it("where the ETA was worked out is a good place: a wide one near the car does not hide that it moved", async () => {
    const { tripId } = await bookAndAccept(sim, rider, driver);
    const trip = (await sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow()) as unknown as TripRow;
    await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute();
    await send({ lat: 59.3345, lng: 18.0649 }, 5);
    pass(1);
    await send(PLACES.sergels, 3000);
    const eta = { target: "pickup", at: sim.clock.now.toISOString() };
    const moved = () => sim.db.transaction().execute((trx) => etaMovedInside(trx, { ...trip, eta } as never, PLACES.sergels));
    expect(await moved()).toBe(true);
  });
});
