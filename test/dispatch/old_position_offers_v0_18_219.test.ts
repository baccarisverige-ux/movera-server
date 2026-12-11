import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { dispatchHandlers } from "../../src/dispatch/runtime.js";
import { rank, type Candidate, type DispatchDoc } from "../../src/dispatch/engine.js";
import { OLD_POSITION_SIMILAR_KM, demoteOldPositions, exclusiveOfferSeconds, oldPositionSecondsOf, oldPositionSecondsProblem } from "../../src/dispatch/oldPosition.js";
import { seedDriver } from "../../src/drivers/service.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { startSession } from "../../src/auth/service.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { setMapCars } from "../support/mapCars.js";
import { call, NORRMALM, SODERMALM, signIn, testWorld, WORLD_JWT_SECRET } from "../support/world.js";

/**
 * Contract v0.18.219 (contract.json#oldPositionOffers; owner chose both A and B after v0.18.218). A driver whose
 * position counts only by the re-send rule (measured more than 300 s ago) may be asleep: (A) his automatic Exclusive
 * offer lives exclusive.oldPositionSeconds (default 8) instead of exclusive.seconds, and (B) he is asked after a driver
 * with a fresh position at a similar distance (0.5 km).
 * A = a parked car whose app re-sends (old position), about 100 m from the pickup. B = a car with a fresh position,
 * about 250 m from the pickup. Before this change A was asked first and held the ride for the full 15 s.
 */

let database: TestDatabase;
let app: FastifyInstance;
let worker: TimerWorker;
let admin: Record<string, string>;
let rider: Record<string, string>;
let riderId = "";
const clock = { now: new Date("2026-12-11T08:00:00Z") };
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));
/** Exclusive only (no Radar), so every automatic offer here is an Exclusive one. */
const dispatchDoc = (exclusive: Record<string, unknown>) => { const d = sample("dispatch_document"); return { ...d, radar: { ...d.radar, on: false }, exclusive: { ...d.exclusive, on: true, seconds: 15, ...exclusive }, start: { mode: "exclusive" } }; };
async function setDispatch(exclusive: Record<string, unknown>) {
  await database.db.updateTable("config_live").set({ document: JSON.stringify(dispatchDoc(exclusive)) }).where("doc", "=", "dispatch").where("zone_id", "=", "Z001").execute();
  forgetLiveDocuments();
}
const SPOTS = { A: { lat: 59.3335, lng: 18.0655 }, B: { lat: 59.3345, lng: 18.0672 } };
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
    { doc: "dispatch", zone_id: "Z001", version: 1, document: JSON.stringify(dispatchDoc({})), published_at: clock.now, published_by: null },
    { doc: "driver_app_config", zone_id: "Z001", version: 1, document: JSON.stringify(sample("driver_app_config")), published_at: clock.now, published_by: null },
    { doc: "rider_app_config", zone_id: "Z001", version: 1, document: JSON.stringify(sample("rider_app_config")), published_at: clock.now, published_by: null },
  ]).execute();
  // The plain nearby answer (no road engine in this file): one item per free car that counts.
  await setMapCars(database.db, "SE", { enabled: false }, clock.now);
  worker = new TimerWorker(database.db, { handlers: { ...dispatchHandlers }, logger: { warn: () => undefined, error: (d, m) => console.error(m, d) }, clock: () => clock.now });
  const phones = { A: TEST_PHONES[1]!, B: TEST_PHONES[2]! };
  for (const key of ["A", "B"] as const) {
    const made = await database.db.transaction().execute((trx) =>
      seedDriver(trx, { phone: phones[key], firstName: `Driver ${key}`, make: "Volvo", model: "V60", year: 2021, color: "Black", plate: `OPO00${key}`, categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now),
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
  await pause(false);
  await setRules(null);
  await setDispatch({});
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


type Row = { id: string; km: number; oldPosition?: boolean; out?: boolean };
const R = (id: string, km: number, oldPosition = false, out = false): Row => ({ id, km, ...(oldPosition ? { oldPosition } : {}), ...(out ? { out } : {}) });

describe("the rules (dispatch/oldPosition.ts = contract.json#oldPositionOffers, cases of fixtures/old_position_offers.json)", () => {
  // The contract's cases, word for word (the server's contract copy gets the file with the v0.18.219 sync).
  const RANKING: Array<[string, Row[], string[]]> = [
    ["old driver first by score, a fresh one 0.3 km farther: the fresh one goes first", [R("old", 0.4, true), R("fresh", 0.7)], ["fresh", "old"]],
    ["the fresh driver is 0.6 km farther: not similar, nothing moves", [R("old", 0.4, true), R("fresh", 1.0)], ["old", "fresh"]],
    ["exactly similarKm farther counts as similar", [R("old", 1.0, true), R("fresh", 1.5)], ["fresh", "old"]],
    ["already after the fresh drivers: unchanged", [R("a", 0.2), R("old", 0.4, true), R("b", 3.0)], ["a", "old", "b"]],
    ["moves below the LAST similar fresh driver, passing others on the way", [R("old", 1.0, true), R("far", 4.0), R("near", 0.9), R("c", 6.0)], ["far", "near", "old", "c"]],
    ["two old drivers keep their order", [R("old1", 0.5, true), R("old2", 0.6, true), R("fresh", 0.8)], ["fresh", "old1", "old2"]],
    ["a fresh driver who may not take the trip (out) does not count", [R("old", 0.4, true), R("blocked", 0.5, false, true)], ["old", "blocked"]],
    ["only old drivers: unchanged", [R("old1", 0.5, true), R("old2", 0.2, true)], ["old1", "old2"]],
  ];
  it.each(RANKING)("ranking: %s", (_name, ranked, order) => {
    expect(OLD_POSITION_SIMILAR_KM).toBe(0.5);
    expect(demoteOldPositions(ranked).map((r) => r.id)).toEqual(order);
  });

  const TIMEOUT: Array<[string, boolean, number, number | null, number]> = [
    ["old position, defaults", true, 15, null, 8],
    ["fresh position", false, 15, 8, 15],
    ["the zone's Exclusive seconds are shorter", true, 6, 8, 6],
    ["setting 30 on a 20 s zone", true, 20, 30, 20],
    ["stored value out of range reads as 8", true, 15, 3, 8],
    ["setting 12", true, 15, 12, 12],
  ];
  it.each(TIMEOUT)("timeout: %s", (_name, old, exclusiveSeconds, setting, seconds) => {
    expect(exclusiveOfferSeconds(exclusiveSeconds, old, oldPositionSecondsOf({ exclusive: setting === null ? {} : { oldPositionSeconds: setting } }))).toBe(seconds);
  });

  it("no old-position driver: the ranking is the same array; the engine's rank applies the rule and never to a driver on a trip", () => {
    const rows = [R("a", 1), R("b", 2)];
    expect(demoteOldPositions(rows)).toBe(rows);
    const doc = dispatchDoc({}) as unknown as DispatchDoc;
    const drivers: Candidate[] = [{ driverId: "old", km: 0.1, oldPosition: true }, { driverId: "fresh", km: 0.3 }];
    expect(rank(doc, drivers, "economy").map((r) => r.id)).toEqual(["fresh", "old"]);
    expect(rank(doc, drivers.map(({ oldPosition: _o, ...d }) => d), "economy").map((r) => r.id)).toEqual(["old", "fresh"]);
    expect(rank(doc, [{ driverId: "old", km: 0.1, oldPosition: true }, { driverId: "far", km: 2 }], "economy").map((r) => r.id)).toEqual(["old", "far"]);
    expect([{}, { exclusive: {} }, { exclusive: { oldPositionSeconds: 5 } }, { exclusive: { oldPositionSeconds: 30 } }].map(oldPositionSecondsProblem)).toEqual([null, null, null, null]);
    for (const bad of [4, 31, 7.5, "8", null]) expect(oldPositionSecondsProblem({ exclusive: { oldPositionSeconds: bad } }), String(bad)).toContain("5 to 30");
  });
});

const offerOf = (tripId: string, key: Key) => database.db.selectFrom("offers").select(["kind", "sent_at", "expires_at", "status"]).where("trip_id", "=", tripId).where("driver_id", "=", drivers[key].id).orderBy("offer_id").execute();
const lifetime = (o: { sent_at: Date; expires_at: Date }) => (o.expires_at.getTime() - o.sent_at.getTime()) / 1000;
/** B keeps a fresh position (its phone measures a new one every minute) while A only re-sends. */
async function parkA(seconds: number) {
  for (let done = 0; done < seconds; done += 60) {
    later(60);
    if (done % 300 === 240) await renew();
    await again("A");
    await fresh("B");
  }
}

describe("automatic dispatch", () => {
  it("(B) the fresh driver 250 m away is asked before the parked car 100 m away; (A) the parked car's offer then lives 8 s, not 15", async () => {
    await parkA(360);
    const tripId = await book();
    expect((await openOffers("B")).map((o) => o.tripId)).toEqual([tripId]);
    expect(await openOffers("A")).toEqual([]);
    const [toB] = await offerOf(tripId, "B");
    expect(toB).toMatchObject({ kind: "exclusive" });
    expect(lifetime(toB!), "a fresh position keeps exclusive.seconds").toBe(15);
    // B lets it run out: the search goes on to A, whose offer is short.
    later(16);
    await again("A");
    await worker.runDue();
    const [toA] = await offerOf(tripId, "A");
    expect(toA).toMatchObject({ kind: "exclusive" });
    expect(lifetime(toA!)).toBe(8);
    expect((await openOffers("A")).map((o) => o.tripId)).toEqual([tripId]);
  });

  it("(A) alone in the zone the parked car is still asked, for 8 s; the next round starts when that offer ends", async () => {
    await database.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", drivers.B.id).execute();
    await standStill(360);
    const tripId = await book();
    const [toA] = await offerOf(tripId, "A");
    expect(lifetime(toA!)).toBe(8);
    const round = await database.db.selectFrom("timers").select(["due_at"]).where("ref_id", "=", tripId).where("kind", "like", "%round%").orderBy("due_at").executeTakeFirst();
    expect(round?.due_at.getTime()).toBe(toA!.expires_at.getTime());
    later(9);
    await again("A");
    await worker.runDue();
    expect((await offerOf(tripId, "A"))[0]!.status).not.toBe("open");
  });

  it("the zone's setting: exclusive.oldPositionSeconds 12 gives 12 s; a zone with exclusive.seconds 6 gives 6 s", async () => {
    await database.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", drivers.B.id).execute();
    await setDispatch({ oldPositionSeconds: 12 });
    await standStill(360);
    const first = await book();
    expect(lifetime((await offerOf(first, "A"))[0]!)).toBe(12);
    await database.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("trip_id", "=", first).execute();
    await database.db.deleteFrom("offers").execute();
    await database.db.deleteFrom("timers").execute();
    await setDispatch({ seconds: 6 });
    later(5);
    await again("A");
    const second = await book();
    expect(lifetime((await offerOf(second, "A"))[0]!)).toBe(6);
  });

  it("a fresh position is unchanged: nearest first, exclusive.seconds", async () => {
    later(30);
    await fresh("A");
    await fresh("B");
    const tripId = await book();
    expect((await openOffers("A")).map((o) => o.tripId)).toEqual([tripId]);
    expect(lifetime((await offerOf(tripId, "A"))[0]!)).toBe(15);
    expect(await openOffers("B")).toEqual([]);
  });

  it("an offer the admin sends keeps its own seconds (assign to the parked car)", async () => {
    await pause(true);
    await standStill(360);
    const tripId = await book();
    const sent = await call(app, "POST", `/admin/trips/${tripId}/assign`, admin, { expectedVersion: await version(tripId), driverId: drivers.A.id });
    expect(sent.statusCode, sent.body).toBe(200);
    expect(lifetime((await offerOf(tripId, "A"))[0]!)).toBe(15);
  });
});

describe("the admin setting", () => {
  it("PUT dispatch: exclusive.oldPositionSeconds 5 to 30, anything else is 400 invalid_document", async () => {
    const draftVersion = async () => ((await call(app, "GET", "/admin/config/dispatch?zoneId=Z001", admin)).json().version as number | undefined) ?? 1;
    for (const bad of [4, 31, 7.5, "8"]) {
      const res = await call(app, "PUT", "/admin/config/dispatch", admin, { expectedVersion: await draftVersion(), zoneId: "Z001", document: dispatchDoc({ oldPositionSeconds: bad }) });
      expect(res.statusCode, String(bad)).toBe(400);
      expect(res.json().reason, String(bad)).toBe("invalid_document");
    }
    const saved = await call(app, "PUT", "/admin/config/dispatch", admin, { expectedVersion: await draftVersion(), zoneId: "Z001", document: dispatchDoc({ oldPositionSeconds: 10 }) });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().document.exclusive.oldPositionSeconds).toBe(10);
  });
});
