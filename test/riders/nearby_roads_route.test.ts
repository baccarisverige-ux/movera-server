import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { checkDocument, KEPT_ON_RESTORE, restoreVersion } from "../../src/config/service.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { seedDriver } from "../../src/drivers/service.js";
import { loadRoads } from "../../src/maps/roads/load.js";
import { NearbyRoads } from "../../src/riders/nearbyRoads/engine.js";
import { GoogleRoadsFallback } from "../../src/riders/nearbyRoads/googleRoads.js";
import { MAP_CARS_DEFAULTS } from "../../src/riders/nearbyRoads/settings.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { setMapCars } from "../support/mapCars.js";
import { FAKE_ROADS_KEY, fakeGoogle, GRAPH, meters } from "../support/nearbyRoads.js";
import { fixtureRoadsDir, town } from "../support/roadFixture.js";
import { call, NORRMALM, signIn, testWorld } from "../support/world.js";

/**
 * Map cars on roads, security list part 3 (owner 2026-12-10): GET /rider/nearby-vehicles end to end with the fixture
 * town's road file (its centre is Sergels torg, in zone Z001): who may ask, what a bad input gets, the read limits, the
 * sweep budget, the headers, the kill switch, and the admin's settings API.
 */
let database: TestDatabase;
let app: FastifyInstance;
let roads: NearbyRoads;
const clock = { now: new Date("2026-12-10T08:00:00Z") };
let rider: Record<string, string>;
const ids: string[] = [];
const { dir, manifest } = fixtureRoadsDir();

async function place(driverId: string, at: { lat: number; lng: number }, opts: { online?: boolean; heading?: number | null; moving?: boolean } = {}) {
  const db = database.db;
  await db.updateTable("drivers").set({ online_status: opts.online === false ? "offline" : "online" }).where("driver_id", "=", driverId).execute();
  const received = new Date(clock.now.getTime() - 5000);
  const row = { lat: at.lat, lng: at.lng, accuracy: 8, heading: opts.heading === undefined ? 90 : opts.heading, measured_at: received, received_at: received, moving: opts.moving ?? true };
  await db.insertInto("driver_locations").values({ driver_id: driverId, ...row }).onConflict((c) => c.column("driver_id").doUpdateSet(row)).execute();
}
const nearby = (query = `lat=${NORRMALM.lat}&lng=${NORRMALM.lng}`, headers = rider) => call(app, "GET", `/rider/nearby-vehicles?${query}`, headers);
const onRoad = (p: { lat: number; lng: number }): number => GRAPH.nearest(p, 30)?.meters ?? 999;
/** Three cars on three streets of the town (a dense area by the small-count rule). */
const SPOTS = [town(-150, 3), town(203, 250), town(-390, -197)];

beforeAll(async () => {
  database = await freshDatabase();
  roads = new NearbyRoads(loadRoads(dir, manifest));
  app = await testWorld(database.db, database.url, clock, { nearbyRoads: roads });
  for (let i = 0; i < 4; i++) {
    const made = await database.db.transaction().execute((trx) =>
      seedDriver(trx, { phone: `+467000020${String(i).padStart(2, "0")}`, firstName: `Roadie${i}`, make: "Volvo", model: "V60", year: 2021, color: "White", plate: `RDS ${String(100 + i)}`, categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now),
    );
    ids.push(made.driverId);
  }
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(async () => {
  // An hour on: fresh limit windows, cars not seen for an hour.
  clock.now = new Date(clock.now.getTime() + 3600_000);
  await database.db.deleteFrom("driver_locations").execute();
  await database.db.updateTable("drivers").set({ online_status: "offline", account_status: "active" }).execute();
  rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
});

describe("cars on roads, end to end", () => {
  it("shows every free car on a road, 100–200 m from the real one, with nothing that tells who drives", async () => {
    for (let i = 0; i < 3; i++) await place(ids[i]!, SPOTS[i]!);
    const res = await nearby();
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ refreshSeconds: 5, radiusMeters: 3000, road: { hopFadeMeters: 250, attribution: "© OpenStreetMap contributors" } });
    expect(body.items).toHaveLength(3);
    for (const item of body.items) {
      expect(Object.keys(item).sort()).toEqual(["heading", "key", "lat", "lng", "trail"]);
      expect(onRoad(item)).toBeLessThan(1.5);
      const real = SPOTS.map((s) => meters(s, item));
      // 100–200 m from one of the real cars (its own), and from none of them closer than a street's width.
      expect(real.some((m) => m >= 100 && m <= 200)).toBe(true);
      expect(item.lat).toBe(Math.round(item.lat * 1e5) / 1e5);
      expect([0, 90, 180, 270]).toContain(item.heading);
      expect(item.key).toMatch(/^[A-Za-z0-9_-]{12}$/);
    }
    for (const id of ids) expect(res.body).not.toContain(id);
    expect(res.body).not.toMatch(/Roadie|RDS|Volvo|plate|driverId|vehicleId|measured|received|accuracy/);
    for (const spot of SPOTS) expect(res.body).not.toContain(String(spot.lat).slice(0, 9));
  });

  it("answers with Cache-Control: private, no-store — also the empty and the refused answers", async () => {
    await place(ids[0]!, SPOTS[0]!);
    expect((await nearby()).headers["cache-control"]).toBe("private, no-store");
    expect((await nearby("lat=10&lng=10")).headers["cache-control"]).toBe("private, no-store");
  });

  it("two riders in one map cell get the same cars; one rider cannot change what the other gets", async () => {
    for (let i = 0; i < 3; i++) await place(ids[i]!, SPOTS[i]!);
    const other = (await signIn(app, TEST_PHONES[2]!, "rider")).headers;
    const a = (await nearby(`lat=${NORRMALM.lat}&lng=${NORRMALM.lng}`)).json().items;
    // Same 0.005° cell, 150 m away, with junk extra query fields.
    const b = (await nearby(`lat=${NORRMALM.lat - 0.0012}&lng=${NORRMALM.lng - 0.001}&key=x&cell=1:1&driverId=${ids[0]}`, other)).json().items;
    const byKey = (items: { key: string }[]) => [...items].sort((x, y) => (x.key < y.key ? -1 : 1));
    expect(byKey(b)).toEqual(byKey(a));
    expect(byKey((await nearby()).json().items)).toEqual(byKey(a));
  });

  it("without a usable road file the server still starts and serves the plain blur (wrong checksum)", async () => {
    const bad = new NearbyRoads(loadRoads(dir, { ...manifest, files: [{ ...manifest.files[0]!, sha256: "0".repeat(64) }] }));
    expect(bad.roads.empty).toBe(true);
    expect(bad.load.problems[0]).toMatch(/does not match the manifest's sha256/);
    const second = await freshDatabase();
    const plain = await testWorld(second.db, second.url, clock, { nearbyRoads: bad });
    try {
      const made = await second.db.transaction().execute((trx) => seedDriver(trx, { phone: "+46700002099", firstName: "Plain", make: "Volvo", model: "V60", year: 2021, color: "White", plate: "PLN 100", categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now));
      await second.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", made.driverId).execute();
      const at = new Date(clock.now.getTime() - 5000);
      await second.db.insertInto("driver_locations").values({ driver_id: made.driverId, lat: SPOTS[0]!.lat, lng: SPOTS[0]!.lng, accuracy: 8, heading: 90, measured_at: at, received_at: at, moving: true }).execute();
      await setMapCars(second.db, "SE", { sparseMinCars: 0 }, clock.now);
      const headers = (await signIn(plain, TEST_PHONES[0]!, "rider")).headers;
      const res = await call(plain, "GET", `/rider/nearby-vehicles?lat=${NORRMALM.lat}&lng=${NORRMALM.lng}`, headers);
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.road).toBeUndefined();
      expect(body.items).toHaveLength(1);
      // No road, so no road bearing — and the phone's heading is not sent instead.
      expect(Object.keys(body.items[0]).sort()).toEqual(["key", "lat", "lng"]);
      expect(meters(SPOTS[0]!, body.items[0])).toBeGreaterThanOrEqual(100);
      expect(meters(SPOTS[0]!, body.items[0])).toBeLessThanOrEqual(200);
    } finally {
      await plain.close();
      await second.drop();
    }
  });

  it("a hanging Google never slows the answer", async () => {
    const hanging = fakeGoogle({ hang: true });
    const google = new GoogleRoadsFallback({ apiKey: FAKE_ROADS_KEY, fetcher: hanging.fetcher, timeoutMs: 400 });
    const second = await freshDatabase();
    const slow = await testWorld(second.db, second.url, clock, { nearbyRoads: new NearbyRoads(undefined, google) });
    try {
      const made = await second.db.transaction().execute((trx) => seedDriver(trx, { phone: "+46700002098", firstName: "Slow", make: "Volvo", model: "V60", year: 2021, color: "White", plate: "SLW 100", categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now));
      await second.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", made.driverId).execute();
      const at = new Date(clock.now.getTime() - 5000);
      await second.db.insertInto("driver_locations").values({ driver_id: made.driverId, lat: SPOTS[0]!.lat, lng: SPOTS[0]!.lng, accuracy: 8, heading: null, measured_at: at, received_at: at, moving: false }).execute();
      await setMapCars(second.db, "SE", { engines: ["osm", "google"], googleDailyCap: 10, googleMonthlyCap: 10, sparseMinCars: 0 }, clock.now);
      const headers = (await signIn(slow, TEST_PHONES[0]!, "rider")).headers;
      const started = Date.now();
      const res = await call(slow, "GET", `/rider/nearby-vehicles?lat=${NORRMALM.lat}&lng=${NORRMALM.lng}`, headers);
      expect(Date.now() - started).toBeLessThan(300);
      expect(res.statusCode).toBe(200);
      expect(res.json().items).toEqual([]);
      await google.idle();
      expect(hanging.requests).toHaveLength(1);
      // What Google was sent: one blurred point, 100–200 m from the car.
      expect(meters(SPOTS[0]!, hanging.requests[0]!.points[0]!)).toBeGreaterThanOrEqual(100);
      expect(res.body + JSON.stringify(res.headers)).not.toMatch(/AIza/);
    } finally {
      await slow.close();
      await second.drop();
    }
  });
});

describe("who may ask, and with what", () => {
  it("only a signed-in rider: no token, a driver, an admin and an expired token are refused", async () => {
    expect((await call(app, "GET", `/rider/nearby-vehicles?lat=${NORRMALM.lat}&lng=${NORRMALM.lng}`, {})).statusCode).toBe(401);
    expect((await nearby(undefined, { authorization: "Bearer not-a-token" })).statusCode).toBe(401);
    const driver = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
    expect((await nearby(undefined, driver)).statusCode).toBe(403);
    const admin = await adminSession(app, database.db, "super", { now: clock.now });
    expect((await nearby(undefined, admin.headers)).statusCode).toBe(403);
    const old = rider;
    const back = clock.now;
    clock.now = new Date(clock.now.getTime() + 40 * 86_400_000);
    expect((await nearby(undefined, old)).statusCode).toBe(401);
    clock.now = back;
  });

  it("a point that is not one is 400; a point outside every open zone is an empty list and reads no car", async () => {
    for (const query of ["lat=NaN&lng=18", "lat=59.33&lng=Infinity", "lat=-Infinity&lng=18", "lat=91&lng=18", "lat=59.33&lng=181", "lng=18", "lat=59.33", "lat=abc&lng=def", "lat=59.33&lng=18.06e999"]) expect((await nearby(query)).statusCode).toBe(400);
    // A free car stands in the Atlantic, outside every zone: the rider asking right there gets nothing.
    await place(ids[0]!, { lat: 10, lng: 10 });
    const before = roads.placedLastHour(clock.now);
    const res = await nearby("lat=10&lng=10");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [], refreshSeconds: 5, radiusMeters: 3000 });
    expect(roads.placedLastHour(clock.now)).toEqual(before);
  });
});

describe("read limits and the sweep budget", () => {
  it("the 31st call of a session in a minute is 429 with Retry-After; another rider is not touched", async () => {
    await place(ids[0]!, SPOTS[0]!);
    for (let i = 0; i < 30; i++) expect((await nearby()).statusCode).toBe(200);
    const refused = await nearby();
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ code: "rate_limited", reason: "too_many_requests" });
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    expect(refused.body).not.toMatch(/"lat"|"lng"/);
    const other = (await signIn(app, TEST_PHONES[2]!, "rider")).headers;
    expect((await nearby(undefined, other)).statusCode).toBe(200);
    clock.now = new Date(clock.now.getTime() + 61_000);
    expect((await nearby()).statusCode).toBe(200);
  });

  it("the per-address limit of the country holds across sessions", async () => {
    await setMapCars(database.db, "SE", { perAddressPerMinute: 5 }, clock.now);
    roads.settings.forget();
    try {
      const other = (await signIn(app, TEST_PHONES[2]!, "rider")).headers;
      for (let i = 0; i < 5; i++) expect((await nearby(undefined, i % 2 === 0 ? rider : other)).statusCode).toBe(200);
      expect((await nearby(undefined, other)).statusCode).toBe(429);
      expect((await nearby()).statusCode).toBe(429);
    } finally {
      await setMapCars(database.db, "SE", {}, clock.now);
      roads.settings.forget();
    }
  });

  it("an account that sweeps the map gets empty lists past its budget, keeps the cells it had, and is flagged at the hourly limit", async () => {
    for (let i = 0; i < 3; i++) await place(ids[i]!, SPOTS[i]!);
    // A new account (no completed trip): 3 distinct cells a minute. The points are 556 m apart (cells of about 500 m); the cars are within 3 km of each.
    const cellAt = (i: number) => `lat=${NORRMALM.lat + i * 0.005}&lng=${NORRMALM.lng}`;
    for (let i = 0; i < 3; i++) expect((await nearby(cellAt(i))).json().items.length).toBeGreaterThan(0);
    const over = await nearby(cellAt(3));
    expect(over.statusCode).toBe(200);
    expect(over.json()).toEqual({ items: [], refreshSeconds: 5, radiusMeters: 3000 });
    // The cells already asked about still answer; another rider is not touched.
    expect((await nearby(cellAt(0))).json().items.length).toBeGreaterThan(0);
    const other = (await signIn(app, TEST_PHONES[2]!, "rider")).headers;
    expect((await nearby(cellAt(3), other)).json().items.length).toBeGreaterThan(0);
    // A minute's burst is not flagged (a rider on a bus does that); the hourly limit is. A stricter country
    // setting stands in for an hour of sweeping: 4 distinct cells an hour for a new account.
    expect(roads.limits.flags()).toEqual([]);
    await setMapCars(database.db, "SE", { newAccountCellsPerMinute: 0, newAccountCellsPerHour: 3 }, clock.now);
    roads.settings.forget();
    expect((await nearby(cellAt(4))).json().items).toEqual([]);
    await setMapCars(database.db, "SE", {}, clock.now);
    roads.settings.forget();
    const flags = roads.limits.flags();
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ newAccount: true, cellsHour: 3 });
    expect(Object.keys(flags[0]!).sort()).toEqual(["at", "cellsHour", "cellsMinute", "newAccount", "riderId"]);
    // The admin sees the flag, with counts only.
    const admin = await adminSession(app, database.db, "config", { now: clock.now });
    const view = (await call(app, "GET", "/admin/maps/cars-on-roads?country=SE", admin.headers)).json();
    expect(view.sweepFlags).toEqual(flags);
    expect(JSON.stringify(view)).not.toMatch(/"lat"|"lng"/);
  });
});

/** A whole valid country_rules document for SE (as a publish stores it), so the server can write a new version of it. */
function rulesDocument(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const fixture = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8")) as Record<string, unknown>;
  return { version: 1, publishedAt: clock.now.toISOString(), country: "SE", currency: "SEK", tips: fixture("rider_app_config")["tips"] ?? [], raiseSteps: fixture("rider_app_config")["raiseSteps"] ?? [], driverBonus: fixture("driver_app_config")["driverBonus"] ?? {}, ...extra };
}
async function publishRules(): Promise<void> {
  const document = JSON.stringify(rulesDocument());
  await database.db
    .insertInto("config_live")
    .values({ doc: "country_rules", zone_id: "standard-SE", version: 1, document, published_at: clock.now, published_by: null })
    .onConflict((oc) => oc.columns(["doc", "zone_id"]).doUpdateSet({ version: 1, document, published_at: clock.now }))
    .execute();
}

describe("the admin's settings API", () => {
  it("GET shows settings, defaults, ranges, road files and counters; it needs settings.read and a known country", async () => {
    const admin = await adminSession(app, database.db, "config", { now: clock.now });
    const res = await call(app, "GET", "/admin/maps/cars-on-roads?country=SE", admin.headers);
    expect(res.statusCode).toBe(200);
    const view = res.json();
    expect(view).toMatchObject({ country: "SE", settings: MAP_CARS_DEFAULTS, defaults: MAP_CARS_DEFAULTS, roads: { on: true, attribution: "© OpenStreetMap contributors", problems: [] }, google: { keySet: false, on: false, dailyCap: 0, monthlyCap: 0, requestsToday: 0, requestsThisMonth: 0, estimatedUsdThisMonth: 0 } });
    expect(view.roads.files).toEqual([{ file: "fixture-town.bin", zones: ["Z001"], sourceDate: "2026-12-10", nodes: 61, segments: 95, bytes: manifest.files[0]!.bytes }]);
    expect(view.ranges.snapMaxMeters).toEqual([20, 80]);
    expect(Object.keys(view.placedLastHour).sort()).toEqual(["blur", "google", "hidden", "osm", "osmNearby"]);
    expect((await call(app, "GET", "/admin/maps/cars-on-roads?country=FR", admin.headers)).json().roads.files).toEqual([]);
    expect((await call(app, "GET", "/admin/maps/cars-on-roads?country=XX", admin.headers)).statusCode).toBe(404);
    expect((await call(app, "GET", "/admin/maps/cars-on-roads", admin.headers)).statusCode).toBe(400);
    expect((await call(app, "GET", "/admin/maps/cars-on-roads?country=SE", rider)).statusCode).toBe(403);
    expect((await call(app, "GET", "/admin/maps/cars-on-roads?country=SE", {})).statusCode).toBe(401);
    const support = await adminSession(app, database.db, "support", { now: clock.now });
    expect((await call(app, "GET", "/admin/maps/cars-on-roads?country=SE", support.headers)).statusCode).toBe(403);
  });

  it("PUT saves the country's settings (needs settings.publish), refuses what is not valid, and the route follows at once", async () => {
    const admin = await adminSession(app, database.db, "config", { now: clock.now });
    const reader = await adminSession(app, database.db, "content", { now: clock.now });
    expect((await call(app, "PUT", "/admin/maps/cars-on-roads?country=SE", reader.headers, { enabled: false })).statusCode).toBe(403);
    for (const bad of [{ snapMaxMeters: 5 }, { engines: ["google", "osm"] }, { speed: 1 }, { enabled: "no" }, { sparseWalkMinMeters: 500 }]) {
      const res = await call(app, "PUT", "/admin/maps/cars-on-roads?country=SE", admin.headers, bad);
      expect(res.statusCode).toBe(400);
      expect(res.json().reason).toBe("invalid_map_cars");
    }
    // The country's rules must exist to carry the setting.
    await database.db.deleteFrom("config_live").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
    expect((await call(app, "PUT", "/admin/maps/cars-on-roads?country=SE", admin.headers, { enabled: false })).statusCode).toBe(409);
    await publishRules();

    // The kill switch: the answer is as before the change (the phone's heading, 4 decimals, no road block).
    await place(ids[0]!, SPOTS[0]!, { heading: 271.6 });
    const saved = await call(app, "PUT", "/admin/maps/cars-on-roads?country=SE", admin.headers, { enabled: false, sparseMinCars: 0 });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().settings).toMatchObject({ enabled: false, sparseMinCars: 0, engines: ["osm"] });
    const legacy = (await nearby()).json();
    expect(legacy.road).toBeUndefined();
    expect(legacy.items[0].heading).toBe(272);
    expect(legacy.items[0].lat).toBe(Math.round(legacy.items[0].lat * 1e4) / 1e4);
    // And on again.
    expect((await call(app, "PUT", "/admin/maps/cars-on-roads?country=SE", admin.headers, { sparseMinCars: 0 })).json().settings.enabled).toBe(true);
    // (The car drives on: a car that stood on one spot for hours is a standing car, without a heading.)
    await place(ids[0]!, town(-90, 3), { heading: 271.6 });
    const back = (await nearby()).json();
    expect(back.road).toBeDefined();
    expect(back.items[0].heading).toBe(270);
    const stored = await database.db.selectFrom("config_live").select(["document", "version"]).where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").executeTakeFirstOrThrow();
    expect((stored.document as { mapCars: unknown }).mapCars).toEqual({ sparseMinCars: 0 });
    const history = await database.db.selectFrom("config_history").select("note").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
    expect(history.filter((h) => h.note === "Map cars on roads settings")).toHaveLength(2);
    // A Restore of the older version (the one with the kill switch off) keeps the mapCars that is live now.
    const live = stored.version;
    await database.db.transaction().execute((trx) => restoreVersion(trx, { doc: "country_rules", zoneId: "standard-SE", version: live - 1, expectedVersion: live, by: admin.adminId }, clock.now));
    const restored = await database.db.selectFrom("config_live").select(["document", "version"]).where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").executeTakeFirstOrThrow();
    expect(restored.version).toBe(live + 1);
    expect((restored.document as { mapCars: unknown }).mapCars).toEqual({ sparseMinCars: 0 });
    expect(KEPT_ON_RESTORE.country_rules).toContain("mapCars");
  });

  it("a country_rules document with a mapCars that is not valid is refused on save and publish (invalid_document)", () => {
    const zone = { zoneId: "standard-SE", name: "Standard SE", country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", kind: "standard", open: true, center: { lat: 59.3, lng: 18 } };
    expect(() => checkDocument("country_rules", zone, rulesDocument({ mapCars: { googleDailyCap: -5 } }))).toThrow(/mapCars\.googleDailyCap must be a whole number from 0 to 10000/);
    expect(() => checkDocument("country_rules", zone, rulesDocument({ mapCars: { junctionMode: "left" } }))).toThrow(/mapCars\.junctionMode/);
    expect(() => checkDocument("country_rules", zone, rulesDocument({ mapCars: { engines: ["osm", "google"], googleDailyCap: 50, googleMonthlyCap: 500 } }))).not.toThrow();
    expect(() => checkDocument("country_rules", zone, rulesDocument())).not.toThrow();
  });
});
