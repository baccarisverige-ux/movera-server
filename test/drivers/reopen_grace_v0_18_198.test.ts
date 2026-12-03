import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { contract, CONTRACTS_DIR } from "../../src/contract/contract.js";
import { seedDriver } from "../../src/drivers/service.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { approveDriverDocuments, approveVehicleDocuments, insertRider, insertTrip } from "../support/seed.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * v0.18.198 (owner 2026-12-03 "Stay online if quick", Rules decisions/driver-g3.md decision 3 amended,
 * contract.json#reopenGrace): GET /driver/profile says resumeOnline while the driver is online and the server heard him
 * (latest position received, or going online) at most reopenGraceSeconds ago (per zone, default 120, 0 = off).
 * The server's clock decides. Each in Sweden (Z001) and France (FR-PC).
 */
const RG = (contract as unknown as { reopenGrace: { default: number; range: [number, number] } }).reopenGrace;
const DEFAULTS = (contract as unknown as { configDefaults: { reopenGraceSeconds: number } }).configDefaults;

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-03T08:00:00Z") };
const STOCKHOLM = { lat: 59.3335, lng: 18.0655 };
const PARIS = { lat: 48.8566, lng: 2.3522 };
const SE = { id: "", phone: TEST_PHONES[1]!, home: STOCKHOLM, zone: "Z001", country: "SE" };
const FR = { id: "", phone: TEST_PHONES[2]!, home: PARIS, zone: "FR-PC", country: "FR" };
type Who = typeof SE;

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  for (const [who, plate] of [[SE, "RG0001"], [FR, "RG0002"]] as const) {
    const made = await database.db.transaction().execute((trx) =>
      seedDriver(trx, { phone: who.phone, firstName: `Driver ${who.country}`, make: "Volvo", model: "V60", year: 2021, color: "Black", plate, categoryIds: ["economy"], zoneIds: [who.zone] }, clock.now),
    );
    who.id = made.driverId;
    await database.db.updateTable("drivers").set({ country: who.country }).where("driver_id", "=", who.id).execute();
    await approveDriverDocuments(database.db, who.id);
    await approveVehicleDocuments(database.db, made.vehicleId, who.id, who.country);
  }
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

const headers = async (who: Who) => (await signIn(app, who.phone, "driver")).headers;
const me = async (who: Who) => (await call(app, "GET", "/driver/profile", await headers(who))).json();
const fix = (at: { lat: number; lng: number }) => ({ ...at, accuracy: 5, measuredAt: clock.now.toISOString() });
const goOnline = async (who: Who) =>
  call(app, "POST", "/driver/availability", await headers(who), { expectedVersion: (await me(who)).version, onlineStatus: "online", location: fix(who.home) });
const later = (seconds: number) => { clock.now = new Date(clock.now.getTime() + seconds * 1000); };
const grace = async (zone: string, seconds: unknown) =>
  database.db.insertInto("config_live").values({ doc: "driver_app_config", zone_id: zone, version: 1, document: JSON.stringify({ offers: { autoOffline: { reopenGraceSeconds: seconds } } }), published_at: clock.now, published_by: null }).execute();

beforeEach(async () => {
  later(24 * 3600);
  await database.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "in", ["in_trip", "driver_to_pickup"]).execute();
  await database.db.deleteFrom("driver_locations").execute();
  await database.db.deleteFrom("config_live").where("doc", "=", "driver_app_config").execute();
  await database.db.updateTable("drivers").set({ online_status: "offline", online_since: null }).where("driver_id", "in", [SE.id, FR.id]).execute();
});

describe("v0.18.198 reopen grace: Driver.resumeOnline on GET /driver/profile", () => {
  it("the contract: default 120 s, range 0-600", () => {
    expect(RG.default).toBe(120);
    expect(RG.range).toEqual([0, 600]);
    expect(DEFAULTS.reopenGraceSeconds).toBe(120);
  });

  for (const who of [SE, FR]) {
    it(`${who.country}: reopened 30 s after the last position -> resumeOnline true; 121 s -> false`, async () => {
      expect((await goOnline(who)).statusCode).toBe(200);
      later(30);
      expect(await me(who)).toMatchObject({ onlineStatus: "online", resumeOnline: true });
      later(91);
      expect(await me(who)).toMatchObject({ onlineStatus: "online", resumeOnline: false });
    });
  }

  it("a newer position received restarts the grace; the zone's setting is used; 0 = never", async () => {
    await grace("FR-PC", 0);
    await grace("Z001", 300);
    expect((await goOnline(SE)).statusCode).toBe(200);
    expect((await goOnline(FR)).statusCode).toBe(200);
    later(200);
    expect((await me(SE)).resumeOnline).toBe(true);
    expect((await me(FR)).resumeOnline).toBe(false);
    later(200);
    expect((await me(SE)).resumeOnline).toBe(false);
    expect((await call(app, "POST", "/driver/location", await headers(SE), { fixes: [fix(SE.home)] })).statusCode).toBeLessThan(300);
    later(10);
    expect((await me(SE)).resumeOnline).toBe(true);
  });

  it("a bad value uses the contract default; offline and on a trip carry no resumeOnline", async () => {
    await grace("Z001", "x");
    expect((await goOnline(SE)).statusCode).toBe(200);
    later(DEFAULTS.reopenGraceSeconds - 5);
    expect((await me(SE)).resumeOnline).toBe(true);
    await database.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", SE.id).execute();
    expect(await me(SE)).not.toHaveProperty("resumeOnline");
    const tripId = await insertTrip(database.db, await insertRider(database.db), { status: "in_trip" });
    await database.db.updateTable("trips").set({ driver_id: SE.id }).where("trip_id", "=", tripId).execute();
    await database.db.updateTable("drivers").set({ online_status: "on_trip" }).where("driver_id", "=", SE.id).execute();
    expect(await me(SE)).not.toHaveProperty("resumeOnline");
  });

  it("the fixture document carries the setting", () => {
    const fx = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/driver_app_config.json`, "utf8"));
    expect(fx.offers.autoOffline.reopenGraceSeconds).toBe(120);
  });
});
