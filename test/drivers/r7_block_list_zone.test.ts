/**
 * R7 (route 49, the list): the zone rule comes before the limit of 200. A person with more than 200 active blocked pairs,
 * the newest 200 of another zone, still shows an admin of zone Z001 the pairs of Z001.
 */
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { call, testWorld } from "../support/world.js";

const MINE = "Z001";
const OTHER = "Z999";
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-11-25T09:00:00Z") };
let driverId = "";
const riders: Record<string, string> = {};
const newest: string[] = [];
type Headers = Record<string, string>;
let mine: Headers;
let other: Headers;
let sup: Headers;

/** One active pair; `age` = minutes before now. `zone` = the trip's zone; none = no trip. */
async function pair(pairId: string, age: number, trip: { zone?: string; missingTripId?: string } = {}) {
  const riderId = await insertRider(database.db);
  let tripId = trip.missingTripId ?? null;
  if (trip.zone) {
    tripId = await insertTrip(database.db, riderId, { driverId, status: "completed" });
    await database.db.updateTable("trips").set({ zone_id: trip.zone }).where("trip_id", "=", tripId).execute();
  }
  await database.db.insertInto("blocked_pairs").values({ pair_id: pairId, rider_id: riderId, driver_id: driverId, blocked_by: "admin", reason: "test", trip_id: tripId, at: new Date(clock.now.getTime() - age * 60_000) }).execute();
  riders[pairId] = riderId;
}
const driverZones = (zoneIds: string[]) => database.db.updateTable("drivers").set({ zone_ids: zoneIds }).where("driver_id", "=", driverId).execute();
async function ids(headers: Headers, query: string): Promise<string[]> {
  const res = await call(app, "GET", `/admin/blocked-pairs?${query}`, headers);
  expect(res.statusCode, res.body).toBe(200);
  expect(Object.keys(res.json())).toEqual(["items"]);
  return (res.json().items as { pairId: string }[]).map((p) => p.pairId);
}

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  driverId = await insertDriver(database.db);
  await pair("bp_old_trip", 1000, { zone: MINE });
  await pair("bp_old_no_trip", 1001);
  await pair("bp_old_lost_trip", 1002, { missingTripId: "trp_not_there" });
  for (let i = 0; i < 200; i++) {
    const id = `bp_new_${String(i).padStart(3, "0")}`;
    await pair(id, i, { zone: OTHER });
    newest.push(id);
  }
  mine = (await adminSession(app, database.db, "support", { now: clock.now, zoneIds: [MINE] })).headers;
  other = (await adminSession(app, database.db, "support", { now: clock.now, zoneIds: [OTHER] })).headers;
  sup = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("R7: the list of blocked pairs keeps the zone rule before the limit", () => {
  it("a pair of the admin's zone by its trip is listed behind 200 newer pairs of another zone", async () => {
    await driverZones([OTHER]);
    expect(await ids(mine, `driverId=${driverId}`)).toEqual(["bp_old_trip"]);
  });

  it("a pair without a trip (or whose trip is not there) is listed by the driver's zone, behind 200 newer pairs", async () => {
    await driverZones(["Z500", MINE]);
    expect(await ids(mine, `driverId=${driverId}`)).toEqual(["bp_old_trip", "bp_old_no_trip", "bp_old_lost_trip"]);
  });

  it("an admin of the other zone never sees a pair of Z001, by driver or by rider", async () => {
    await driverZones([MINE]);
    expect(await ids(other, `driverId=${driverId}`)).toEqual(newest);
    for (const id of ["bp_old_trip", "bp_old_no_trip", "bp_old_lost_trip"]) expect(await ids(other, `riderId=${riders[id]}`), id).toEqual([]);
    // The trip's zone alone decides when the trip is there, also when the driver drives in the other zone.
    await driverZones([OTHER]);
    expect(await ids(other, `riderId=${riders["bp_old_trip"]}`)).toEqual([]);
  });

  it("a Super admin gets the newest 200 pairs of every zone, newest first", async () => {
    await driverZones([MINE]);
    expect(await ids(sup, `driverId=${driverId}`)).toEqual(newest);
    expect(await ids(sup, `riderId=${riders["bp_old_trip"]}`)).toEqual(["bp_old_trip"]);
  });
});
