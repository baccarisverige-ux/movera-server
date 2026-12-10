import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { seedDriver } from "../../src/drivers/service.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import type { RoadsClient } from "../../src/maps/googleRoads.js";
import { haversineKm, type LatLng } from "../../src/maps/routing.js";
import { BLUR_MAX_METERS, BLUR_MIN_METERS, NearbyCache, nearbyVehicles } from "../../src/riders/nearby.js";
import { dbSnapDeps, RoadSnapper, SNAP_CELL_METERS, SNAP_MAX_METERS, snapCallsToday, snapSettingFor, takeSnapCall } from "../../src/riders/roadSnap.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, NORRMALM, testWorld } from "../support/world.js";

/**
 * map-cars-snap (docs/contract-notes/map-cars-snap.md), with the database: the per-country daily cap across copies,
 * the shared cell store, the setting saved by the admin on the country standard, and GET /rider/nearby-vehicles' cars.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-10T10:00:00Z") };
const SECRET = "nearby-secret-at-least-32-characters-long";
const ids: string[] = [];
const north = (meters: number) => ({ lat: NORRMALM.lat + meters / 111_320, lng: NORRMALM.lng });
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));
const rules = (riderNearby: unknown) => {
  const r = sample("rider_app_config"), d = sample("driver_app_config");
  return { version: 1, publishedAt: clock.now.toISOString(), country: "SE", currency: "SEK", tips: r.tips ?? [], raiseSteps: r.raiseSteps ?? [], driverBonus: d.driverBonus ?? {}, riderNearby };
};

class FakeRoads implements RoadsClient {
  calls = 0;
  async nearestRoads(points: LatLng[]): Promise<Array<LatLng | null>> {
    this.calls++;
    return points.map((p) => ({ lat: p.lat + 30 / 111_320, lng: p.lng }));
  }
}

async function place(driverId: string, at: LatLng) {
  await database.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", driverId).execute();
  const received = new Date(clock.now.getTime() - 5000);
  const row = { lat: at.lat, lng: at.lng, accuracy: 8, heading: 90, measured_at: received, received_at: received, moving: true };
  await database.db.insertInto("driver_locations").values({ driver_id: driverId, ...row }).onConflict((c) => c.column("driver_id").doUpdateSet(row)).execute();
}

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  for (const doc of ["driver_app_config", "rider_app_config"]) {
    await database.db.insertInto("config_live").values({ doc: doc as never, zone_id: "Z001", version: 1, document: JSON.stringify(sample(doc)), published_at: clock.now, published_by: null }).execute();
  }
  for (let i = 0; i < 3; i++) {
    const made = await database.db.transaction().execute((trx) =>
      seedDriver(trx, { phone: `+467000020${String(i).padStart(2, "0")}`, firstName: `Snap${i}`, make: "Volvo", model: "V60", year: 2021, color: "White", plate: `SNP ${100 + i}`, categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now),
    );
    ids.push(made.driverId);
  }
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(async () => {
  clock.now = new Date(clock.now.getTime() + 3600_000);
  await database.db.deleteFrom("driver_locations").execute();
  await database.db.deleteFrom("google_road_snap_calls_daily").execute();
  await database.db.deleteFrom("road_snap_cells").execute();
});

describe("road snap with the database", () => {
  it("the daily cap holds across parallel callers, per country", async () => {
    const results = await Promise.all(Array.from({ length: 12 }, () => takeSnapCall(database.db, "SE", 5, clock.now)));
    expect(results.filter(Boolean)).toHaveLength(5);
    expect(await snapCallsToday(database.db, "SE", clock.now)).toBe(5);
    expect(await takeSnapCall(database.db, "FR", 5, clock.now)).toBe(true);
    expect(await takeSnapCall(database.db, "SE", 0, clock.now)).toBe(false);
  });

  it("GET nearby: the cars on the road, within blur + snap of the real car; the cells are shared, Google asked once", async () => {
    await place(ids[0]!, north(300));
    await place(ids[1]!, north(900));
    const roads = new FakeRoads();
    const snapper = new RoadSnapper(roads, dbSnapDeps(database.db), { minMeters: BLUR_MIN_METERS });
    const plain = await nearbyVehicles(database.db, NORRMALM, SECRET, clock.now);
    const snapped = await nearbyVehicles(database.db, NORRMALM, SECRET, clock.now, undefined, snapper);
    expect(snapped.items).toHaveLength(2);
    expect(roads.calls).toBe(1);
    const reals = [north(300), north(900)];
    snapped.items.forEach((car, i) => {
      expect(car.key).toBe(plain.items[i]!.key);
      expect(car.lat !== plain.items[i]!.lat || car.lng !== plain.items[i]!.lng).toBe(true);
      const d = haversineKm(car, reals[i]!) * 1000;
      expect(d).toBeGreaterThan(BLUR_MIN_METERS - 12);
      expect(d).toBeLessThan(BLUR_MAX_METERS + SNAP_CELL_METERS + SNAP_MAX_METERS + 12);
    });
    expect(await snapCallsToday(database.db, "SE", clock.now)).toBe(1);
    expect(Number((await database.db.selectFrom("road_snap_cells").select((eb) => eb.fn.countAll().as("n")).executeTakeFirstOrThrow()).n)).toBe(2);
    // The shared store holds geography only: nothing of a driver.
    const stored = JSON.stringify(await database.db.selectFrom("road_snap_cells").selectAll().execute());
    for (const id of ids) expect(stored).not.toContain(id);
    // A second copy (fresh memory, with the grid cache on) reads the shared cells: no new Google call.
    const other = new RoadSnapper(roads, dbSnapDeps(database.db), { minMeters: BLUR_MIN_METERS });
    const again = await nearbyVehicles(database.db, NORRMALM, SECRET, clock.now, new NearbyCache(2500), other);
    expect(again.items.map((c) => [c.lat, c.lng])).toEqual(snapped.items.map((c) => [c.lat, c.lng]));
    expect(roads.calls).toBe(1);
  });

  it("the admin saves riderNearby.snapToRoads on the country standard; switched off, the cars are only blurred", async () => {
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    expect(await snapSettingFor(database.db, "SE")).toEqual({ enabled: true, dailyCallCap: 3000 });
    const bad = await call(app, "PUT", "/admin/config/country_rules", admin, { expectedVersion: 1, country: "SE", document: rules({ snapToRoads: { enabled: true, dailyCallCap: -1 } }) });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().reason).toBe("invalid_document");
    const zone = await call(app, "PUT", "/admin/config/country_rules", admin, { expectedVersion: 1, zoneId: "Z001", document: rules({ snapToRoads: { enabled: false } }) });
    expect(zone.statusCode).toBe(400);
    expect(zone.json().reason).toBe("snap_to_roads_country_only");
    const saved = await call(app, "PUT", "/admin/config/country_rules", admin, { expectedVersion: 1, country: "SE", document: rules({ snapToRoads: { enabled: false, dailyCallCap: 800 } }) });
    expect(saved.statusCode, saved.body).toBe(200);
    const published = await call(app, "POST", "/admin/config/country_rules/publish", admin, { country: "SE", expectedVersion: saved.json().version });
    expect(published.statusCode, published.body).toBeLessThan(300);
    expect(await snapSettingFor(database.db, "SE")).toEqual({ enabled: false, dailyCallCap: 800 });
    const read = await call(app, "GET", "/admin/config/country_rules?country=SE", admin);
    expect(read.json().document.riderNearby).toEqual({ snapToRoads: { enabled: false, dailyCallCap: 800 } });

    await place(ids[0]!, north(300));
    const roads = new FakeRoads();
    const snapper = new RoadSnapper(roads, dbSnapDeps(database.db), { minMeters: BLUR_MIN_METERS });
    const plain = await nearbyVehicles(database.db, NORRMALM, SECRET, clock.now);
    const off = await nearbyVehicles(database.db, NORRMALM, SECRET, clock.now, undefined, snapper);
    expect(off.items).toEqual(plain.items);
    expect(roads.calls).toBe(0);
  });
});
