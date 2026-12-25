import { DEFAULT_TOP_RATED_ROW_ON } from "../../src/config/topRatedRow.js";
import { SEARCHING_SHEET_DEFAULTS } from "../../src/config/searchingSheet.js";
import { TEST_CODE } from "../../src/auth/service.js";
import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { CONTRACTS_DIR, contract } from "../../src/contract/contract.js";
import { seedTestPhones, TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONFIG_CHANNEL } from "../../src/config/service.js";
import { readEnv } from "../../src/env.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

let database: TestDatabase;
let app: FastifyInstance;
let listener: pg.Client;
const published: Array<{ doc: string; zoneId: string; version: number }> = [];
const clock = { now: new Date("2026-10-24T10:00:00Z") };
const advance = (seconds: number) => (clock.now = new Date(clock.now.getTime() + seconds * 1000));
const SECRET = "config-test-secret".padEnd(48, "z");

const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8")) as Record<string, unknown>;
const forZone = (doc: Record<string, unknown>, zoneId: string) => ({ ...doc, zoneId });

let keys = 0;
const key = () => `config-key-${String(++keys).padStart(8, "0")}`;
const send = (method: "GET" | "PUT" | "POST", url: string, headers: Record<string, string>, payload?: unknown) =>
  app.inject({ method, url: `/api/v1${url}`, headers: { ...headers, ...(method === "GET" ? {} : { "content-type": "application/json", "idempotency-key": key() }) }, ...(payload === undefined ? {} : { payload: payload as object }) });

async function riderHeaders() {
  const phone = TEST_PHONES[0]!;
  const challenge = await app.inject({ method: "POST", url: "/api/v1/auth/otp/request", payload: { phone, app: "rider" } });
  const verify = await app.inject({ method: "POST", url: "/api/v1/auth/otp/verify", payload: { phone, sessionId: challenge.json().sessionId, code: TEST_CODE } });
  return { authorization: `Bearer ${verify.json().accessToken}` };
}

beforeAll(async () => {
  database = await freshDatabase();
  await seedTestPhones(database.db);
  app = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: SECRET }), logger: false, db: database.db, clock: () => clock.now });
  listener = new pg.Client({ connectionString: database.url });
  await listener.connect();
  listener.on("notification", (message) => published.push(JSON.parse(message.payload ?? "{}")));
  await listener.query(`LISTEN ${CONFIG_CHANNEL}`);
});
afterAll(async () => {
  await listener.end();
  await app.close();
  await database.drop();
});
beforeEach(() => {
  advance(3600);
});

describe("drafts", () => {
  it("nothing yet: 404 config_not_found; the first save uses expectedVersion 1; a stale save is 409 with the draft", async () => {
    const owner = await adminSession(app, database.db, "super", { now: clock.now });
    const missing = await send("GET", "/admin/config/rider_app_config?zoneId=Z002", owner.headers);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ reason: "config_not_found" });

    const doc = forZone(sample("rider_app_config"), "Z002");
    const saved = await send("PUT", "/admin/config/rider_app_config", owner.headers, { expectedVersion: 1, zoneId: "Z002", document: doc });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ doc: "rider_app_config", zoneId: "Z002", version: 2, liveVersion: 0, document: doc, updatedBy: owner.adminId });

    const stale = await send("PUT", "/admin/config/rider_app_config", owner.headers, { expectedVersion: 1, zoneId: "Z002", document: doc });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: "version_mismatch", projection: { version: 2 } });
  });

  it("a document outside the contract, for another zone or in another currency is refused", async () => {
    const owner = await adminSession(app, database.db, "super", { now: clock.now });
    const bad = await send("PUT", "/admin/config/pricing", owner.headers, { expectedVersion: 1, zoneId: "Z003", document: { zoneId: "Z003" } });
    expect(bad.json()).toMatchObject({ code: "invalid_request", reason: "invalid_document" });
    const other = await send("PUT", "/admin/config/pricing", owner.headers, { expectedVersion: 1, zoneId: "Z003", document: sample("pricing_document") });
    expect(other.json()).toMatchObject({ reason: "zone_mismatch" });
    const euros = await send("PUT", "/admin/config/pricing", owner.headers, { expectedVersion: 1, zoneId: "Z003", document: { ...forZone(sample("pricing_document"), "Z003"), currency: "EUR" } });
    expect(euros.json()).toMatchObject({ code: "invalid_request" });
    expect((await send("GET", "/admin/config/pricing?zoneId=NOPE", owner.headers)).json()).toMatchObject({ reason: "zone_not_found" });
  });

  it("an admin limited to some zones cannot touch others; a viewer cannot edit", async () => {
    const local = await adminSession(app, database.db, "config", { zoneIds: ["Z002"], now: clock.now });
    expect((await send("GET", "/admin/config/rider_app_config?zoneId=Z001", local.headers)).json()).toMatchObject({ code: "forbidden", reason: "zone_out_of_scope" });
    const viewer = await adminSession(app, database.db, "viewer", { now: clock.now });
    const res = await send("PUT", "/admin/config/rider_app_config", viewer.headers, { expectedVersion: 1, zoneId: "Z001", document: sample("rider_app_config") });
    expect(res.json()).toMatchObject({ code: "forbidden", reason: "missing_permission" });
  });
});

describe("publish", () => {
  it("a Super admin publishes at once: version 1, 2, … stamped into the document, the apps read it, a notification goes out", async () => {
    const owner = await adminSession(app, database.db, "super", { now: clock.now });
    const rider = await riderHeaders();
    expect((await send("GET", "/rider/config?zoneId=Z004", rider)).json()).toMatchObject({ reason: "config_not_published" });

    const doc = forZone(sample("rider_app_config"), "Z004");
    await send("PUT", "/admin/config/rider_app_config", owner.headers, { expectedVersion: 1, zoneId: "Z004", document: doc });
    published.length = 0;
    const first = await send("POST", "/admin/config/rider_app_config/publish", owner.headers, { expectedVersion: 2, zoneId: "Z004", note: "first" });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ doc: "rider_app_config", zoneId: "Z004", version: 1, publishedAt: clock.now.toISOString() });

    const served = await send("GET", "/rider/config?zoneId=Z004", rider);
    expect(served.statusCode).toBe(200);
    // v0.18.10 (contract.json#finish.paymentMethods.served): the server adds what it takes today (cash).
    // v0.18.19 (liveFixes.horizon): the served bookingHorizonDays is the zone's maxAheadDays (v0.18.227: default 6, was 90).
    // v0.18.115 (contract.json#pickupSpots): booking.pickupSpots.on is always served (missing = on).
    // v0.18.144 (contract.json#liveLocation.setting): liveLocation is always served (missing = off, 30 m, 8 s).
    // v0.18.192 (contract.json#searchingSheet.server): searchingSheet is always served complete.
    // v0.18.204 (contract.json#livePickupEta.riderConfig): features.livePickupEta is the zone's dispatch switch (off here).
    // v0.18.205 (contract.json#guestBooking.flag): features.guestBooking is the zone switch, default on.
    // v0.18.257 (contract.json#topRatedRow, J22): topRatedRow.on is always served (missing = the one default, Q113 open).
    expect(served.json()).toEqual({ ...doc, topRatedRow: { on: DEFAULT_TOP_RATED_ROW_ON }, features: { ...(doc as unknown as { features: object }).features, livePickupEta: false, guestBooking: true }, booking: { ...(doc as unknown as { booking: object }).booking, bookingHorizonDays: 6, reservationsOn: true, pickupSpots: { on: true } }, version: 1, publishedAt: clock.now.toISOString(), dontMatchAgain: { on: true, atStars: 1 }, shareTrip: { on: true }, liveLocation: { share: false, adjustPickupMeters: 30, sendEverySeconds: 8 }, searchingSheet: SEARCHING_SHEET_DEFAULTS, driverProfile: { on: true, reviews: false }, crashReports: { on: true }, vouchersEnabled: false /* v0.18.227 P2b D-V: the country's promotions switch is off */, emergencyNumbers: (contract as unknown as { configDefaults: { emergencyNumbers: Record<string, unknown> } }).configDefaults.emergencyNumbers["SE"], // v0.18.223 (cardPayments.served, RULED-HIDE-PAYMENTS): card / Apple Pay are not listed while the zone switch is off.
      paymentOptions: ((doc as { paymentMethods?: string[] }).paymentMethods ?? []).filter((m: string) => m !== "card" && m !== "apple_pay").map((method: string) => ({ method, status: "available" })), cardPayments: { on: false, holdPercent: 20 } });

    advance(60);
    const draft = (await send("GET", "/admin/config/rider_app_config?zoneId=Z004", owner.headers)).json();
    const second = await send("POST", "/admin/config/rider_app_config/publish", owner.headers, { expectedVersion: draft.version, zoneId: "Z004" });
    expect(second.json()).toMatchObject({ version: 2 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(published.filter((p) => p.zoneId === "Z004").map((p) => p.version)).toEqual([1, 2]);

    const history = await database.db.selectFrom("config_history").select(["version", "note"]).where("zone_id", "=", "Z004").orderBy("version").execute();
    expect(history).toEqual([{ version: 1, note: "first" }, { version: 2, note: null }]);
    const audit = await database.db.selectFrom("admin_audit").select("action").where("zone_id", "=", "Z004").execute();
    expect(audit.map((a) => a.action)).toContain("config.publish");
  });

  it("pricing and dispatch are never served to the apps", async () => {
    const rider = await riderHeaders();
    const res = await app.inject({ method: "GET", url: "/api/v1/rider/config/pricing", headers: rider });
    expect(res.statusCode).toBe(404);
  });

  it("v0.8.0: any admin with the publish right publishes at once (200, no second admin); without it, 403", async () => {
    const editorA = await adminSession(app, database.db, "config", { now: clock.now });
    const viewer = await adminSession(app, database.db, "viewer", { now: clock.now });
    const doc = forZone(sample("driver_app_config"), "Z005");
    await send("PUT", "/admin/config/driver_app_config", editorA.headers, { expectedVersion: 1, zoneId: "Z005", document: doc });

    const refused = await send("POST", "/admin/config/driver_app_config/publish", viewer.headers, { expectedVersion: 2, zoneId: "Z005" });
    expect(refused.json()).toMatchObject({ code: "forbidden", reason: "missing_permission" });
    const asked = await send("POST", "/admin/config/driver_app_config/publish", editorA.headers, { expectedVersion: 2, zoneId: "Z005" });
    expect(asked.statusCode).toBe(200);
    expect(asked.json()).toEqual({ doc: "driver_app_config", zoneId: "Z005", version: 1, publishedAt: clock.now.toISOString() });
    const live = await database.db.selectFrom("config_live").selectAll().where("zone_id", "=", "Z005").executeTakeFirstOrThrow();
    expect(live).toMatchObject({ doc: "driver_app_config", version: 1, published_by: editorA.adminId });
    expect(await database.db.selectFrom("approvals").select("approval_id").where("target_id", "=", "driver_app_config").execute()).toEqual([]);
  });

  it("a publish of a draft that changed since fails with version_mismatch; the version the admin sends is ignored", async () => {
    const editorA = await adminSession(app, database.db, "config", { now: clock.now });
    const editorB = await adminSession(app, database.db, "config", { now: clock.now });
    const doc = { ...forZone(sample("rider_app_config"), "Z009"), version: 41 };
    await send("PUT", "/admin/config/rider_app_config", editorA.headers, { expectedVersion: 1, zoneId: "Z009", document: doc });
    await send("PUT", "/admin/config/rider_app_config", editorB.headers, { expectedVersion: 2, zoneId: "Z009", document: doc });
    const stale = await send("POST", "/admin/config/rider_app_config/publish", editorA.headers, { expectedVersion: 2, zoneId: "Z009" });
    expect(stale.json()).toMatchObject({ code: "version_mismatch", reason: "draft_changed" });
    const ok = await send("POST", "/admin/config/rider_app_config/publish", editorA.headers, { expectedVersion: 3, zoneId: "Z009" });
    expect(ok.json()).toMatchObject({ version: 1 });
  });

  it("dispatch rules need dispatch.edit; the publish replays with the same key", async () => {
    const config = await adminSession(app, database.db, "config", { now: clock.now });
    const owner = await adminSession(app, database.db, "super", { now: clock.now });
    const doc = forZone(sample("dispatch_document"), "Z003");
    expect((await send("PUT", "/admin/config/dispatch", config.headers, { expectedVersion: 1, zoneId: "Z003", document: doc })).json()).toMatchObject({ reason: "missing_permission" });
    await send("PUT", "/admin/config/dispatch", owner.headers, { expectedVersion: 1, zoneId: "Z003", document: doc });
    const headers = { ...owner.headers, "content-type": "application/json", "idempotency-key": "publish-dispatch-z003-key" };
    const first = await app.inject({ method: "POST", url: "/api/v1/admin/config/dispatch/publish", headers, payload: { expectedVersion: 2, zoneId: "Z003" } });
    const replay = await app.inject({ method: "POST", url: "/api/v1/admin/config/dispatch/publish", headers, payload: { expectedVersion: 2, zoneId: "Z003" } });
    expect(first.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
    expect((await database.db.selectFrom("config_history").select("version").where("doc", "=", "dispatch").where("zone_id", "=", "Z003").execute()).length).toBe(1);
  });
});

describe("driver config", () => {
  it("a driver gets their zone's document, else the default zone's", async () => {
    const owner = await adminSession(app, database.db, "super", { now: clock.now });
    const doc = forZone(sample("driver_app_config"), "Z001");
    await send("PUT", "/admin/config/driver_app_config", owner.headers, { expectedVersion: 1, zoneId: "Z001", document: doc });
    await send("POST", "/admin/config/driver_app_config/publish", owner.headers, { expectedVersion: 2, zoneId: "Z001" });
    const phone = TEST_PHONES[1]!;
    const challenge = await app.inject({ method: "POST", url: "/api/v1/auth/otp/request", payload: { phone, app: "driver" } });
    const verify = await app.inject({ method: "POST", url: "/api/v1/auth/otp/verify", payload: { phone, sessionId: challenge.json().sessionId, code: TEST_CODE } });
    const res = await send("GET", "/driver/config", { authorization: `Bearer ${verify.json().accessToken}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ zoneId: "Z001", version: 1 });
    const rider = await riderHeaders();
    expect((await send("GET", "/driver/config", rider)).json()).toMatchObject({ code: "forbidden", reason: "wrong_actor" });
  });
});

describe("route-eta-2026-12-01: liveTraffic.roadLines.reroutesPerTrip saves (contract copy 0.18.194)", () => {
  // Fable round 6: maxCallsPerTrip is the safety ceiling (10-50); the schema refuses an old 1-4 value on save.
  it("a published reroutesPerTrip is kept and read by the server; out of range is refused", async () => {
    const owner = await adminSession(app, database.db, "super", { now: clock.now });
    const base = forZone(sample("dispatch_document"), "Z004") as Record<string, unknown>;
    const doc = { ...base, liveTraffic: { on: true, offRouteMeters: 200, offRouteSeconds: 30, behindMinutes: 5, roadLines: { on: true, maxCallsPerTrip: 20, reroutesPerTrip: 6 } } };
    const saved = await send("PUT", "/admin/config/dispatch", owner.headers, { expectedVersion: 1, zoneId: "Z004", document: doc });
    expect(saved.statusCode, saved.body).toBe(200);
    const bad = await send("PUT", "/admin/config/dispatch", owner.headers, { expectedVersion: saved.json().version, zoneId: "Z004", document: { ...doc, liveTraffic: { ...doc.liveTraffic, roadLines: { on: true, maxCallsPerTrip: 20, reroutesPerTrip: 21 } } } });
    expect(bad.statusCode).toBe(400);
    const headers = { ...owner.headers, "content-type": "application/json", "idempotency-key": "publish-dispatch-z004-reroutes" };
    const published = await app.inject({ method: "POST", url: "/api/v1/admin/config/dispatch/publish", headers, payload: { expectedVersion: saved.json().version, zoneId: "Z004" } });
    expect(published.statusCode, published.body).toBe(200);
    const { liveTrafficSettings } = await import("../../src/maps/liveTraffic.js");
    expect((await liveTrafficSettings(database.db, "Z004")).roadLines.reroutesPerTrip).toBe(6);
  });
});

// Fable round 7 (blocker): an OLD saved maxCallsPerTrip (1-4, the v0.18.171 range) must still publish and restore;
// the server reads any value below 10 as the safety ceiling 20.
describe("Fable round 7: an old maxCallsPerTrip 1-4 still publishes and restores (reads as 20)", () => {
  const ZONE = "Z009";
  const publish = async (headers: Record<string, string>, expectedVersion: number, key: string) =>
    app.inject({ method: "POST", url: "/api/v1/admin/config/dispatch/publish", headers: { ...headers, "content-type": "application/json", "idempotency-key": key }, payload: { expectedVersion, zoneId: ZONE } });
  const draftOf = async (headers: Record<string, string>) => {
    const res = await send("GET", `/admin/config/dispatch?zoneId=${ZONE}`, headers);
    if (res.statusCode === 404) return { version: 1, liveVersion: 0 }; // no document yet: the first save uses 1
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as { version: number; liveVersion: number };
  };
  const oldDoc = () => {
    const base = forZone(sample("dispatch_document"), ZONE) as Record<string, unknown>;
    return { ...base, liveTraffic: { on: true, offRouteMeters: 200, offRouteSeconds: 30, behindMinutes: 5, roadLines: { on: true, maxCallsPerTrip: 20, reroutesPerTrip: 8 } } };
  };
  /** Sets maxCallsPerTrip inside a stored document (as it was saved before v0.18.194). */
  const withCalls = (document: unknown, n: number) => {
    const d = structuredClone(document) as { liveTraffic: { roadLines: Record<string, unknown> } };
    d.liveTraffic.roadLines.maxCallsPerTrip = n;
    return JSON.stringify(d);
  };

  it("publish an old draft with maxCallsPerTrip 4: 200, effective 20", async () => {
    const owner = await adminSession(app, database.db, "super", { now: clock.now });
    const saved = await send("PUT", "/admin/config/dispatch", owner.headers, { expectedVersion: (await draftOf(owner.headers)).version, zoneId: ZONE, document: oldDoc() });
    expect(saved.statusCode, saved.body).toBe(200);
    const row = await database.db.selectFrom("config_drafts").select("document").where("doc", "=", "dispatch").where("zone_id", "=", ZONE).executeTakeFirstOrThrow();
    await database.db.updateTable("config_drafts").set({ document: withCalls(row.document, 4) as never }).where("doc", "=", "dispatch").where("zone_id", "=", ZONE).execute();
    const published = await publish(owner.headers, saved.json().version, "r7-publish-old-draft-key");
    expect(published.statusCode, published.body).toBe(200);
    const { liveTrafficSettings } = await import("../../src/maps/liveTraffic.js");
    expect((await liveTrafficSettings(database.db, ZONE)).roadLines.maxCallsPerTrip).toBe(20);
  });

  it("restore an old published version with maxCallsPerTrip 4: 200, effective 20", async () => {
    const owner = await adminSession(app, database.db, "super", { now: clock.now });
    const first = await draftOf(owner.headers);
    const a = await send("PUT", "/admin/config/dispatch", owner.headers, { expectedVersion: first.version, zoneId: ZONE, document: oldDoc() });
    expect(a.statusCode, a.body).toBe(200);
    const pa = await publish(owner.headers, a.json().version, "r7-restore-version-a-key");
    expect(pa.statusCode, pa.body).toBe(200);
    const oldVersion = (await draftOf(owner.headers)).liveVersion;
    // The history row of that version, as it was saved before v0.18.194 (maxCallsPerTrip 4).
    const hist = await database.db.selectFrom("config_history").select("document").where("doc", "=", "dispatch").where("zone_id", "=", ZONE).where("version", "=", oldVersion).executeTakeFirstOrThrow();
    await database.db.updateTable("config_history").set({ document: withCalls(hist.document, 4) as never }).where("doc", "=", "dispatch").where("zone_id", "=", ZONE).where("version", "=", oldVersion).execute();
    const b = await send("PUT", "/admin/config/dispatch", owner.headers, { expectedVersion: (await draftOf(owner.headers)).version, zoneId: ZONE, document: { ...oldDoc(), liveTraffic: { ...oldDoc().liveTraffic, roadLines: { on: true, maxCallsPerTrip: 30, reroutesPerTrip: 8 } } } });
    expect(b.statusCode, b.body).toBe(200);
    const pb = await publish(owner.headers, b.json().version, "r7-restore-version-b-key");
    expect(pb.statusCode, pb.body).toBe(200);
    const live = (await draftOf(owner.headers)).liveVersion;
    const restored = await send("POST", "/admin/config/dispatch/restore", owner.headers, { zoneId: ZONE, expectedVersion: live, version: oldVersion });
    expect(restored.statusCode, restored.body).toBe(200);
    const { liveTrafficSettings } = await import("../../src/maps/liveTraffic.js");
    expect((await liveTrafficSettings(database.db, ZONE)).roadLines.maxCallsPerTrip).toBe(20);
  });
});
