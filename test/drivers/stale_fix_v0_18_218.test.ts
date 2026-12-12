import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { schemaProblem } from "../../src/contract/schemas.js";
import { dispatchHandlers } from "../../src/dispatch/runtime.js";
import { POSITION_FRESH_SECONDS, RECEIVED_WITHIN_SECONDS, positionCountsRow, resentOf, staleFixMinutesOf, staleFixProblem, staleUntilOf } from "../../src/drivers/fixAge.js";
import { DISPATCH_FIX_MAX_AGE_SECONDS, STALE_AFTER_SECONDS, seedDriver } from "../../src/drivers/service.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { startSession } from "../../src/auth/service.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { setMapCars } from "../support/mapCars.js";
import { call, NORRMALM, SODERMALM, signIn, testWorld, WORLD_JWT_SECRET } from "../support/world.js";

/**
 * Contract v0.18.218 (contract.json#staleFix; owner "A: stay visible up to 30 min"). The bug: a driver app in the
 * background on a phone that stands still sends its last position again with its real measured time; after 300 s the
 * driver was dropped from the rider's nearby cars and from dispatch while he stayed online. Now a fix sent with resentAt
 * from a car that stands still counts for CountryRules.staleFixMaxMinutes (default 20, owner; range 5-60).
 * A = the new driver app (sends resentAt), B = an older app (does not). Both stand still near Sergels torg.
 * Every "counts" expectation on A fails on the server before this change; every expectation on B passes before and after.
 */

let database: TestDatabase;
let app: FastifyInstance;
let worker: TimerWorker;
let admin: Record<string, string>;
let rider: Record<string, string>;
let riderId = "";
const clock = { now: new Date("2026-12-11T08:00:00Z") };
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));
const SPOTS = { A: { lat: 59.3335, lng: 18.0655 }, B: { lat: 59.3345, lng: 18.0665 } };
type Key = keyof typeof SPOTS;
const drivers: Record<Key, { id: string; vehicleId: string; headers: Record<string, string> }> = {} as never;
/** When each driver's phone last measured a position. */
const measured: Record<Key, Date> = { A: clock.now, B: clock.now };
const later = (seconds: number) => void (clock.now = new Date(clock.now.getTime() + seconds * 1000));

/** A newly measured position (what every app sends while the phone gives positions). */
async function fresh(key: Key, moving = false) {
  measured[key] = clock.now;
  return call(app, "POST", "/driver/location", drivers[key].headers, { fixes: [{ ...SPOTS[key], accuracy: 5, moving, measuredAt: clock.now.toISOString() }] });
}
/** The phone gave nothing new: the last position again. The new app adds resentAt, the old app does not. */
async function again(key: Key, opts: { moving?: boolean; resentAt?: string | null } = {}) {
  const resentAt = opts.resentAt === null ? undefined : opts.resentAt ?? (key === "A" ? clock.now.toISOString() : undefined);
  return call(app, "POST", "/driver/location", drivers[key].headers, { fixes: [{ ...SPOTS[key], accuracy: 5, moving: opts.moving ?? false, measuredAt: measured[key].toISOString(), ...(resentAt ? { resentAt } : {}) }] });
}
/** The test clock jumps far: new access tokens for the three apps (the drivers' by refresh, as the app does). */
async function renew() {
  const made = await database.db.transaction().execute((trx) => startSession(trx, { jwtSecret: WORLD_JWT_SECRET }, { actor: "rider", subjectId: riderId, zones: [] }, {}, clock.now));
  rider = { authorization: `Bearer ${made.accessToken}` };
  admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
  for (const key of ["A", "B"] as const) drivers[key].headers = (await signIn(app, ({ A: TEST_PHONES[1], B: TEST_PHONES[2] } as const)[key]!, "driver")).headers;
}
/** Both phones stand still for `seconds` and keep sending their last position every 60 s. */
async function standStill(seconds: number, opts: { movingA?: boolean } = {}) {
  for (let done = 0; done < seconds; done += 60) {
    later(Math.min(60, seconds - done));
    if (done % 300 === 240) await renew();
    await again("A", { moving: opts.movingA ?? false });
    await again("B");
  }
}
async function setRules(extra: Record<string, unknown> | null) {
  await database.db.deleteFrom("config_live").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
  if (extra !== null) await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 1, document: JSON.stringify(rules(extra)), published_at: clock.now, published_by: null }).execute();
  forgetLiveDocuments();
}
const rules = (extra: Record<string, unknown>) => {
  const r = sample("rider_app_config"), d = sample("driver_app_config");
  return { version: 1, publishedAt: clock.now.toISOString(), country: "SE", currency: "SEK", tips: r.tips ?? [], raiseSteps: r.raiseSteps ?? [], driverBonus: d.driverBonus ?? {}, ...extra };
};
const nearbyCount = async () => {
  const res = await call(app, "GET", `/rider/nearby-vehicles?lat=${NORRMALM.lat}&lng=${NORRMALM.lng}`, rider);
  expect(res.statusCode, res.body).toBe(200);
  return (res.json().items as unknown[]).length;
};
const quote = async () => (await call(app, "POST", "/quotes", rider, { pickup: NORRMALM, dropoff: SODERMALM, stops: [], categoryIds: ["economy"] })).json().quotes[0] as { quoteId: string; pickupEtaSeconds: number | null; availability: string };
async function book() {
  const q = await quote();
  const trip = (await call(app, "POST", "/trips", rider, { quoteId: q.quoteId, categoryId: "economy", pickup: NORRMALM, dropoff: SODERMALM, stops: [], kind: "live", paymentMethod: "cash" })).json();
  if (typeof trip.tripId !== "string") throw new Error(`booking failed: ${JSON.stringify(trip)}`);
  await worker.runDue();
  return trip.tripId as string;
}
const openOffers = async (key: Key) => (await call(app, "GET", "/driver/offers", drivers[key].headers)).json().items as Array<{ offerId: string; tripId: string; pickupDistanceMeters?: number }>;
const version = async (tripId: string) => (await call(app, "GET", `/admin/trips/${tripId}`, admin)).json().version as number;
const pause = async (paused: boolean) => {
  await database.db.deleteFrom("dispatch_controls").execute();
  if (paused) await database.db.insertInto("dispatch_controls").values({ zone_id: "Z001", paused: true, mode: null, by: null, at: clock.now, version: 1 }).execute();
};
const onlineStatus = async (key: Key) => (await call(app, "GET", "/driver/profile", drivers[key].headers)).json().onlineStatus as string;

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  await database.db.insertInto("config_live").values([
    { doc: "dispatch", zone_id: "Z001", version: 1, document: JSON.stringify({ ...sample("dispatch_document"), livePickupEta: { on: true } }), published_at: clock.now, published_by: null },
    { doc: "driver_app_config", zone_id: "Z001", version: 1, document: JSON.stringify(sample("driver_app_config")), published_at: clock.now, published_by: null },
    { doc: "rider_app_config", zone_id: "Z001", version: 1, document: JSON.stringify(sample("rider_app_config")), published_at: clock.now, published_by: null },
  ]).execute();
  // The plain nearby answer (no road engine in this file): one item per free car that counts.
  await setMapCars(database.db, "SE", { enabled: false }, clock.now);
  worker = new TimerWorker(database.db, { handlers: { ...dispatchHandlers }, logger: { warn: () => undefined, error: (d, m) => console.error(m, d) }, clock: () => clock.now });
  const phones = { A: TEST_PHONES[1]!, B: TEST_PHONES[2]! };
  for (const key of ["A", "B"] as const) {
    const made = await database.db.transaction().execute((trx) =>
      seedDriver(trx, { phone: phones[key], firstName: `Driver ${key}`, make: "Volvo", model: "V60", year: 2021, color: "Black", plate: `STF00${key}`, categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now),
    );
    drivers[key] = { id: made.driverId, vehicleId: made.vehicleId, headers: {} };
    await database.db.updateTable("drivers").set({ country: "SE" }).where("driver_id", "=", made.driverId).execute();
  }
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

beforeEach(async () => {
  later(3 * 3600);
  admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
  await database.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_admin", "cancelled_by_rider", "expired"]).execute();
  await database.db.deleteFrom("timers").execute();
  await database.db.deleteFrom("offers").execute();
  await database.db.deleteFrom("driver_locations").execute();
  await pause(true);
  await setRules(null);
  await setMapCars(database.db, "SE", { enabled: false }, clock.now);
  const signed = await signIn(app, TEST_PHONES[0]!, "rider");
  rider = signed.headers;
  riderId = JSON.parse(Buffer.from(signed.token.split(".")[1]!, "base64url").toString()).sub;
  for (const key of ["A", "B"] as const) {
    drivers[key].headers = (await signIn(app, ({ A: TEST_PHONES[1], B: TEST_PHONES[2] } as const)[key]!, "driver")).headers;
    await database.db.updateTable("drivers").set({ online_status: "online", online_since: clock.now, last_free_at: clock.now, account_status: "active", offline_reason: null, offline_note: null, offline_at: null }).where("driver_id", "=", drivers[key].id).execute();
    await database.db.updateTable("vehicles").set({ status: "approved" }).where("vehicle_id", "=", drivers[key].vehicleId).execute();
    expect((await fresh(key)).json()).toMatchObject({ accepted: 1 });
  }
});

describe("the rule (drivers/fixAge.ts = contract.json#staleFix.rule, cases of fixtures/stale_fix.json)", () => {
  // The contract's cases, word for word (the server's contract copy gets the file with the v0.18.218 sync).
  const CASES: Array<[string, number, number, boolean, boolean, number, boolean]> = [
    ["fresh fix, old app", 20, 5, false, false, 20, true],
    ["old app, still phone, 6 min: today's rule", 360, 5, false, false, 20, false],
    ["re-sent, still, 6 min", 360, 5, true, false, 20, true],
    ["re-sent, still, 19 min 59 s", 1199, 5, true, false, 20, true],
    ["re-sent, still, 20 min: over", 1200, 5, true, false, 20, false],
    ["re-sent, moving, 6 min: 300 s rule", 360, 5, true, true, 20, false],
    ["re-sent, moving, 4 min: still fresh", 240, 5, true, true, 20, true],
    ["re-sent, still, the phone went silent 121 s ago", 600, 121, true, false, 20, false],
    ["setting 5: 6 min is over", 360, 5, true, false, 5, false],
    ["setting 60: 59 min counts", 3540, 5, true, false, 60, true],
  ];
  it.each(CASES)("%s", (_name, measuredAge, receivedAge, resent, moving, minutes, counts) => {
    const now = new Date("2026-12-11T12:00:00Z");
    const measuredAt = new Date(now.getTime() - measuredAge * 1000);
    const receivedAt = new Date(now.getTime() - receivedAge * 1000);
    const resentAt = resent ? resentOf({ resentAt: receivedAt.toISOString() }, measuredAt, receivedAt) : null;
    expect(resentAt === null).toBe(!resent);
    const row = { measured_at: measuredAt, received_at: receivedAt, stale_until: staleUntilOf({ moving }, measuredAt, resentAt, minutes) };
    expect(positionCountsRow(row, now)).toBe(counts);
  });

  it("the windows are the ones of before; the setting reads defensively; a wrong resentAt is no resentAt", () => {
    expect([POSITION_FRESH_SECONDS, RECEIVED_WITHIN_SECONDS]).toEqual([DISPATCH_FIX_MAX_AGE_SECONDS, STALE_AFTER_SECONDS]);
    expect([undefined, null, 4, 61, 7.5, "x", 5, 60, "45"].map(staleFixMinutesOf)).toEqual([20, 20, 20, 20, 20, 20, 5, 60, 45]);
    expect([{}, { staleFixMaxMinutes: 5 }, { staleFixMaxMinutes: 60 }].map(staleFixProblem)).toEqual([null, null, null]);
    for (const bad of [4, 61, 7.5, "30", null, true]) expect(staleFixProblem({ staleFixMaxMinutes: bad }), String(bad)).toContain("5 to 60");
    const now = new Date("2026-12-11T12:00:00Z");
    const at = new Date(now.getTime() - 400_000);
    const iso = (ms: number) => new Date(now.getTime() + ms).toISOString();
    expect(resentOf({}, at, now)).toBeNull();
    expect(resentOf({ resentAt: iso(-500_000) }, at, now), "before measuredAt").toBeNull();
    expect(resentOf({ resentAt: iso(61_000) }, at, now), "ahead of the server").toBeNull();
    expect(resentOf({ resentAt: iso(-601_000) }, new Date(now.getTime() - 900_000), now), "sent long ago").toBeNull();
    expect(resentOf({ resentAt: iso(-2_000) }, at, now)?.toISOString()).toBe(iso(-2_000));
  });
});

describe("a still phone that sends its last position again", () => {
  it("nearby cars: the new app's car stays on the rider's map after 6 min, the old app's car leaves it (as before)", async () => {
    expect(await nearbyCount()).toBe(2);
    await standStill(360);
    expect(await nearbyCount()).toBe(1);
    const rows = await database.db.selectFrom("driver_locations").select(["driver_id", "resent_at", "stale_until", "measured_at"]).orderBy("driver_id").execute();
    const a = rows.find((r) => r.driver_id === drivers.A.id)!, b = rows.find((r) => r.driver_id === drivers.B.id)!;
    expect(a.resent_at?.toISOString()).toBe(clock.now.toISOString());
    expect(a.stale_until?.getTime()).toBe(a.measured_at.getTime() + 20 * 60_000);
    expect(a.measured_at.toISOString(), "measuredAt stays the real GPS time").toBe(measured.A.toISOString());
    expect([b.resent_at, b.stale_until]).toEqual([null, null]);
    // Both are still online: going offline is decided by the received time, unchanged.
    expect([await onlineStatus("A"), await onlineStatus("B")]).toEqual(["online", "online"]);
  });

  it("dispatch: the automatic search offers the ride to the new app's driver, with the distance from his last known point", async () => {
    await pause(false);
    await standStill(360);
    const tripId = await book();
    const offersA = await openOffers("A");
    expect(offersA.map((o) => o.tripId)).toEqual([tripId]);
    expect(await openOffers("B")).toEqual([]);
    const offer = await database.db.selectFrom("offers").select(["pickup_meters", "pickup_eta_seconds"]).where("trip_id", "=", tripId).where("driver_id", "=", drivers.A.id).executeTakeFirstOrThrow();
    // Sergels torg to A's stored point: about 100 m in a straight line (dispatch km x road factor).
    expect(Number(offer.pickup_meters)).toBeGreaterThan(50);
    expect(Number(offer.pickup_meters)).toBeLessThan(500);
    expect(offer.pickup_eta_seconds).toBe(60);
  });

  it("pickup time and upgrade read: Quote.pickupEtaSeconds and GET /rider/pickup-eta use his last known point", async () => {
    await database.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", drivers.B.id).execute();
    await standStill(360);
    const q = await quote();
    expect(q.pickupEtaSeconds).toBe(60);
    expect(q.availability).toBe("available");
    later(11);
    await again("A");
    const eta = (await call(app, "GET", `/rider/pickup-eta?lat=${NORRMALM.lat}&lng=${NORRMALM.lng}`, rider)).json();
    const economy = (eta.categories as Array<{ categoryId: string; etaSeconds: number | null; source: string }>).find((c) => c.categoryId === "economy")!;
    // A number from the last known point; not "live" (live = a position measured in the last freshFixSeconds, unchanged).
    expect(economy).toMatchObject({ etaSeconds: 60, source: "estimate" });
  });

  it("the old app alone: no pickup time and the category reads busy (the behaviour of before)", async () => {
    await database.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", drivers.A.id).execute();
    await standStill(360);
    const q = await quote();
    expect([q.pickupEtaSeconds, q.availability]).toEqual([null, "busy"]);
  });

  it("admin offers: the nearby picker lists him with distance and pickup time, assign reaches him; the old app's driver is skipped", async () => {
    await standStill(360);
    const tripId = await book();
    const near = (await call(app, "GET", `/admin/trips/${tripId}/nearby-drivers?scope=radius&radiusKm=5`, admin)).json();
    expect((near.items as Array<{ driverId: string }>).map((d) => d.driverId)).toEqual([drivers.A.id]);
    expect(near.items[0]).toMatchObject({ pickupEtaSeconds: 60, location: { measuredAt: measured.A.toISOString() } });
    expect(near.items[0].distanceMeters).toBeGreaterThan(50);
    const zone = (await call(app, "GET", `/admin/trips/${tripId}/nearby-drivers?scope=zone`, admin)).json();
    expect((zone.items as Array<{ driverId: string }>).map((d) => d.driverId)).toEqual([drivers.A.id]);
    const toB = await call(app, "POST", `/admin/trips/${tripId}/assign`, admin, { expectedVersion: await version(tripId), driverId: drivers.B.id });
    expect(toB.statusCode, toB.body).toBeGreaterThanOrEqual(400);
    expect(await openOffers("B")).toEqual([]);
    const toA = await call(app, "POST", `/admin/trips/${tripId}/assign`, admin, { expectedVersion: await version(tripId), driverId: drivers.A.id });
    expect(toA.statusCode, toA.body).toBe(200);
    expect((await openOffers("A")).map((o) => o.tripId)).toEqual([tripId]);
  });

  it("admin radar group: the free members that count get it", async () => {
    await standStill(360);
    const tripId = await book();
    const sent = await call(app, "POST", `/admin/trips/${tripId}/radar-group`, admin, { expectedVersion: await version(tripId), driverIds: [drivers.A.id, drivers.B.id] });
    expect(sent.statusCode, sent.body).toBe(200);
    expect((await openOffers("A")).map((o) => o.tripId)).toEqual([tripId]);
    expect(await openOffers("B")).toEqual([]);
  });

  it("admin live map: 'old position, measured X min ago' fields; the driver is not stale (his phone keeps sending)", async () => {
    await standStill(420);
    const items = (await call(app, "GET", "/admin/live/drivers?zoneIds=Z001", admin)).json().items as Array<Record<string, unknown> & { driverId: string; location: Record<string, unknown> }>;
    const a = items.find((d) => d.driverId === drivers.A.id)!, b = items.find((d) => d.driverId === drivers.B.id)!;
    expect(a).toMatchObject({ oldPosition: true, positionAgeSeconds: 420, stale: false, onlineStatus: "online" });
    expect(a.location).toMatchObject({ measuredAt: measured.A.toISOString(), resentAt: clock.now.toISOString() });
    expect(b).toMatchObject({ oldPosition: true, positionAgeSeconds: 420, stale: false });
    expect(b.location).not.toHaveProperty("resentAt");
    // A newly measured position clears all of it.
    later(10);
    await fresh("A");
    const again2 = ((await call(app, "GET", "/admin/live/drivers?zoneIds=Z001", admin)).json().items as Array<Record<string, unknown> & { driverId: string; location: Record<string, unknown> }>).find((d) => d.driverId === drivers.A.id)!;
    expect(again2).toMatchObject({ oldPosition: false, positionAgeSeconds: 0 });
    expect(again2.location).not.toHaveProperty("resentAt");
    const row = await database.db.selectFrom("driver_locations").select(["resent_at", "stale_until"]).where("driver_id", "=", drivers.A.id).executeTakeFirstOrThrow();
    expect([row.resent_at, row.stale_until]).toEqual([null, null]);
  });
});

describe("the limits of the rule", () => {
  it("a moving driver with a dead GPS keeps the 5-minute rule, also with resentAt", async () => {
    await pause(false);
    await database.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", drivers.B.id).execute();
    later(5);
    await fresh("A", true);
    await standStill(240, { movingA: true });
    expect(await nearbyCount(), "4 min: still counts").toBe(1);
    await standStill(120, { movingA: true });
    expect(await nearbyCount(), "6 min: gone").toBe(0);
    const tripId = await book();
    expect(await openOffers("A")).toEqual([]);
    expect((await call(app, "GET", `/admin/trips/${tripId}/nearby-drivers?scope=radius&radiusKm=5`, admin)).json().items).toEqual([]);
    const row = await database.db.selectFrom("driver_locations").select(["resent_at", "stale_until"]).where("driver_id", "=", drivers.A.id).executeTakeFirstOrThrow();
    expect(row.resent_at).not.toBeNull();
    expect(row.stale_until).toBeNull();
    // After 10 minutes such a fix is not stored any more (as before), so the no-position rule can set him offline.
    later(245);
    expect((await again("A", { moving: true })).json()).toMatchObject({ accepted: 0 });
  });

  it("default 20 min (also for a driver without a country): counts at 19 min, not stored after 20 min", async () => {
    await database.db.updateTable("drivers").set({ country: null }).where("driver_id", "=", drivers.A.id).execute();
    await standStill(19 * 60);
    expect(await nearbyCount()).toBe(1);
    later(61);
    expect((await again("A")).json()).toMatchObject({ accepted: 0 });
    expect(await nearbyCount()).toBe(0);
    await database.db.updateTable("drivers").set({ country: "SE" }).where("driver_id", "=", drivers.A.id).execute();
  });

  it("the phone goes silent: after 120 s without a send the re-sent position no longer counts", async () => {
    await standStill(360);
    expect(await nearbyCount()).toBe(1);
    later(121);
    expect(await nearbyCount()).toBe(0);
  });

  it("CountryRules.staleFixMaxMinutes of the driver's country: 5 ends it at 5 min, 60 keeps it for 59 min", async () => {
    await setRules({ staleFixMaxMinutes: 5 });
    await standStill(360);
    expect(await nearbyCount(), "setting 5, 6 min").toBe(0);
    // Still stored up to 10 minutes (never less than before), so he is not set offline earlier than before.
    expect((await again("A")).json()).toMatchObject({ accepted: 1 });
    await setRules({ staleFixMaxMinutes: 60 });
    later(5);
    await fresh("A");
    await fresh("B");
    await standStill(59 * 60);
    expect(await nearbyCount(), "setting 60, 59 min").toBe(1);
    later(61);
    expect((await again("A")).json()).toMatchObject({ accepted: 0 });
  });

  it("a resentAt that cannot be right is handled as none: before measuredAt, or far ahead of the server", async () => {
    later(360);
    const before = new Date(measured.A.getTime() - 1000).toISOString();
    expect((await again("A", { resentAt: before })).json()).toMatchObject({ accepted: 1 });
    expect(await nearbyCount()).toBe(0);
    const ahead = new Date(clock.now.getTime() + 5 * 60_000).toISOString();
    expect((await again("A", { resentAt: ahead })).json()).toMatchObject({ accepted: 1 });
    expect(await nearbyCount()).toBe(0);
    // Not a timestamp at all: GeoFix.resentAt is a date-time in the contract's schema (openapi part 2210), so the body
    // is malformed and refused like any malformed field (400 invalid_body). "Never refused for that" is about a real
    // timestamp outside the window (the two cases above). Before v0.18.221 the server's contract copy did not know
    // resentAt yet, so the schema let any string through.
    const malformed = await again("A", { resentAt: "yesterday" });
    expect([malformed.statusCode, malformed.json()]).toMatchObject([400, { reason: "invalid_body" }]);
    expect(await nearbyCount()).toBe(0);
    expect((await again("A")).json()).toMatchObject({ accepted: 1 });
    expect(await nearbyCount()).toBe(1);
  });
});

describe("an older driver app (no resentAt): exactly the behaviour of before", () => {
  it("counts for 300 s, then not; stored for 10 minutes, then not; never a mark", async () => {
    await database.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", drivers.A.id).execute();
    later(299);
    await again("B");
    expect(await nearbyCount()).toBe(1);
    later(2);
    await again("B");
    expect(await nearbyCount()).toBe(0);
    later(298);
    expect((await again("B")).json()).toMatchObject({ accepted: 1 });
    later(2);
    expect((await again("B")).json()).toMatchObject({ accepted: 0 });
    const row = await database.db.selectFrom("driver_locations").select(["resent_at", "stale_until"]).where("driver_id", "=", drivers.B.id).executeTakeFirstOrThrow();
    expect([row.resent_at, row.stale_until]).toEqual([null, null]);
  });
});

describe("the admin setting", () => {
  const draftVersion = async () => ((await call(app, "GET", "/admin/config/country_rules?country=SE", admin)).json().version as number | undefined) ?? 1;
  it("PUT country_rules: 5 to 60 whole minutes, anything else is 400 invalid_document; the saved value is published and read", async () => {
    for (const bad of [4, 61, 12.5, "30", null]) {
      const res = await call(app, "PUT", "/admin/config/country_rules", admin, { expectedVersion: await draftVersion(), country: "SE", document: rules({ staleFixMaxMinutes: bad }) });
      expect(res.statusCode, String(bad)).toBe(400);
      expect(res.json().reason, String(bad)).toBe("invalid_document");
    }
    const saved = await call(app, "PUT", "/admin/config/country_rules", admin, { expectedVersion: await draftVersion(), country: "SE", document: rules({ staleFixMaxMinutes: 12 }) });
    expect(saved.statusCode, saved.body).toBe(200);
    const published = await call(app, "POST", "/admin/config/country_rules/publish", admin, { country: "SE", expectedVersion: saved.json().version });
    expect(published.statusCode, published.body).toBeLessThan(300);
    await standStill(660);
    expect(await nearbyCount(), "11 min of 12").toBe(1);
    await standStill(120);
    expect(await nearbyCount(), "13 min of 12").toBe(0);
  });

  it("the driver app's exact wire format is accepted: resentAt with 6 fraction digits (Dart toIso8601String) or 3 (JS), plus Z", async () => {
    // Driver main writes resentAt and measuredAt as _now().toUtc().toIso8601String() (live_driver_services.dart):
    // "YYYY-MM-DDTHH:MM:SS.ffffffZ". GeoFix.resentAt (openapi part 2210) is a date-time with 1-9 fraction digits.
    const fix = (resentAt: string) => ({ fixes: [{ ...SPOTS.A, accuracy: 5, moving: false, measuredAt: "2026-12-12T18:01:02.123456Z", resentAt }] });
    for (const wire of ["2026-12-12T18:01:09.123456Z", "2026-12-12T18:01:09.123Z", "2026-12-12T18:01:09Z"]) {
      expect(schemaProblem("LocationBatch", fix(wire)), wire).toBeNull();
    }
    for (const wrong of ["yesterday", "2026-12-12 18:01:09Z", "2026-12-12T18:01:09.123456", "2026-12-12T18:01:09.1234567890Z"]) {
      expect(schemaProblem("LocationBatch", fix(wrong)), wrong).not.toBeNull();
    }
    // Through POST /driver/location: the 6-digit form is stored as a re-send, so the still phone's car counts.
    later(360);
    const sixDigits = clock.now.toISOString().replace(/\.(\d{3})Z$/, ".$1456Z");
    expect(sixDigits).toMatch(/\.\d{6}Z$/);
    expect((await again("A", { resentAt: sixDigits })).json()).toMatchObject({ accepted: 1 });
    expect(await nearbyCount()).toBe(1);
  });
});
