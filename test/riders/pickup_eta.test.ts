import { readFileSync } from "node:fs";
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { startSession } from "../../src/auth/service.js";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { seedDriver } from "../../src/drivers/service.js";
import { readEnv } from "../../src/env.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { buildApp } from "../../src/app.js";
import { driverReadCount } from "../../src/riders/pickupEta.js";
import { insertTrip } from "../support/seed.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, NORRMALM, SODERMALM, signIn, testWorld, WORLD_JWT_SECRET } from "../support/world.js";

/**
 * v0.18.204 (contract.json#livePickupEta; Fable live ETA step 2): GET /rider/pickup-eta, the live pickup ETA per
 * category for Choose your ride. The same estimator as Quote.pickupEtaSeconds; the zone's free drivers cached 10 s and
 * the ETA worked out from the exact pickup; live only on a fix at most freshFixSeconds old; a per-session limit.
 */

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-10-24T10:00:00Z") };
let rider: Record<string, string>;
let riderId: string;
const ids: string[] = [];
const north = (meters: number, from: { lat: number; lng: number } = NORRMALM) => ({ lat: from.lat + meters / 111_320, lng: from.lng });

async function place(driverId: string, at: { lat: number; lng: number }, opts: { online?: boolean; secondsAgo?: number } = {}) {
  const db = database.db;
  await db.updateTable("drivers").set({ online_status: opts.online === false ? "offline" : "online" }).where("driver_id", "=", driverId).execute();
  const fixAt = new Date(clock.now.getTime() - (opts.secondsAgo ?? 5) * 1000);
  const row = { lat: at.lat, lng: at.lng, accuracy: 8, heading: 0, measured_at: fixAt, received_at: clock.now, moving: false };
  await db.insertInto("driver_locations").values({ driver_id: driverId, ...row }).onConflict((c) => c.column("driver_id").doUpdateSet(row)).execute();
}

async function setDispatch(document: Record<string, unknown> | null) {
  await database.db.deleteFrom("config_live").where("doc", "=", "dispatch").where("zone_id", "=", "Z001").execute();
  if (document !== null) await database.db.insertInto("config_live").values({ doc: "dispatch", zone_id: "Z001", version: 1, document: JSON.stringify(document), published_at: clock.now, published_by: null }).execute();
  forgetLiveDocuments();
}
const ON = { livePickupEta: { on: true } };
const eta = (at: { lat: number; lng: number } = NORRMALM, headers = rider) => call(app, "GET", `/rider/pickup-eta?lat=${at.lat}&lng=${at.lng}`, headers);
const byCat = (body: { categories: Array<Record<string, unknown>> }) => Object.fromEntries(body.categories.map((c) => [c["categoryId"], c]));
async function sessions(n: number): Promise<Array<Record<string, string>>> {
  const made = await Promise.all(Array.from({ length: n }, () => database.db.transaction().execute((trx) => startSession(trx, { jwtSecret: WORLD_JWT_SECRET }, { actor: "rider", subjectId: riderId, zones: [] }, {}, clock.now))));
  return made.map((s) => ({ authorization: `Bearer ${s.accessToken}` }));
}
const later = (seconds: number) => void (clock.now = new Date(clock.now.getTime() + seconds * 1000));

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  const riderDoc = readFileSync(`${CONTRACTS_DIR}/fixtures/config/rider_app_config.json`, "utf8");
  await database.db.insertInto("config_live").values({ doc: "rider_app_config", zone_id: "Z001", version: 1, document: riderDoc, published_at: clock.now, published_by: null }).execute();
  const cats = [["economy"], ["economy"], ["comfort"], ["economy"]];
  for (let i = 0; i < cats.length; i++) {
    const made = await database.db.transaction().execute((trx) =>
      seedDriver(trx, { phone: `+467000020${String(i).padStart(2, "0")}`, firstName: `Eta${i}`, make: "Volvo", model: "V60", year: 2021, color: "White", plate: `ETA ${String(100 + i)}`, categoryIds: cats[i]!, zoneIds: ["Z001"] }, clock.now),
    );
    ids.push(made.driverId);
  }
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(async () => {
  later(3600);
  await database.db.deleteFrom("driver_locations").execute();
  await database.db.updateTable("drivers").set({ online_status: "offline", account_status: "active" }).execute();
  await setDispatch(ON);
  const signed = await signIn(app, TEST_PHONES[0]!, "rider");
  rider = signed.headers;
  riderId = JSON.parse(Buffer.from(signed.token.split(".")[1]!, "base64url").toString()).sub;
});

describe("GET /rider/pickup-eta (v0.18.204)", () => {
  it("same as the quote: each category's etaSeconds equals Quote.pickupEtaSeconds for the same pickup and moment", async () => {
    await place(ids[0]!, north(2000));
    await place(ids[2]!, north(3500));
    const res = await eta();
    expect(res.statusCode, res.body).toBe(200);
    const q = await call(app, "POST", "/quotes", rider, { pickup: NORRMALM, dropoff: SODERMALM, stops: [] });
    expect(q.statusCode, q.body).toBe(201);
    const quotes = Object.fromEntries((q.json().quotes as Array<Record<string, unknown>>).map((x) => [x["categoryId"], x["pickupEtaSeconds"]]));
    const got = byCat(res.json());
    expect(Object.keys(got)).toEqual(Object.keys(quotes));
    for (const [cat, seconds] of Object.entries(quotes)) expect(got[cat]!["etaSeconds"], cat).toBe(seconds);
    expect(got["economy"]!["etaSeconds"]).not.toBeNull();
  });

  it("live against estimate: a 20 s fix is live with measuredAt, a 60 s fix is estimate, no free car is live with null", async () => {
    await place(ids[0]!, north(2000), { secondsAgo: 20 });
    let body = res200(await eta());
    expect(body.serverTime).toBe(clock.now.toISOString());
    expect(byCat(body)["economy"]).toEqual({ categoryId: "economy", etaSeconds: expect.any(Number), source: "live", measuredAt: clock.now.toISOString() });
    expect(byCat(body)["premium"]).toEqual({ categoryId: "premium", etaSeconds: null, source: "live", measuredAt: clock.now.toISOString() });
    later(11);
    await place(ids[0]!, north(2000), { secondsAgo: 60 });
    body = res200(await eta());
    const e = byCat(body)["economy"]!;
    expect(e["source"]).toBe("estimate");
    expect(e["etaSeconds"]).toEqual(expect.any(Number));
  });

  it("who counts as free: on a trip, offline, wrong category or zone, or a fix older than 300 s is never used", async () => {
    await place(ids[2]!, north(500)); // comfort only
    await place(ids[1]!, north(800), { online: false });
    await place(ids[3]!, north(900), { secondsAgo: 301 });
    await place(ids[0]!, north(4000));
    const far = byCat(res200(await eta()))["economy"]!["etaSeconds"];
    // Only the 4 km driver counts for economy.
    expect(far).toBe(Math.max(60, Math.round((Math.floor(4 * 1.25 * 10 + 0.5) / 10 / 24) * 3600)));
    later(11);
    await database.db.updateTable("drivers").set({ zone_ids: ["Z999"] }).where("driver_id", "=", ids[0]!).execute();
    expect(byCat(res200(await eta()))["economy"]!["etaSeconds"]).toBeNull();
    await database.db.updateTable("drivers").set({ zone_ids: ["Z001"] }).where("driver_id", "=", ids[0]!).execute();
    later(11);
    expect(byCat(res200(await eta()))["economy"]!["etaSeconds"]).toBe(far);
    const tripId = await insertTrip(database.db, riderId, { status: "accepted", driverId: ids[0]! });
    later(11);
    expect(byCat(res200(await eta()))["economy"]!["etaSeconds"]).toBeNull();
    await database.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("trip_id", "=", tripId).execute();
  });

  it("exact point: two pickups 300 m apart in the same cell get different ETAs that match their distances", async () => {
    const base = { lat: 59.3326, lng: 18.0649 };
    const a = { lat: Math.floor(base.lat / 0.005) * 0.005 + 0.0003, lng: base.lng };
    const b = north(300, a);
    expect(Math.floor(b.lat / 0.005)).toBe(Math.floor(a.lat / 0.005)); // the same 0.005-degree cell
    await place(ids[0]!, north(3000, a));
    const ea = byCat(res200(await eta(a)))["economy"]!["etaSeconds"] as number;
    const eb = byCat(res200(await eta(b)))["economy"]!["etaSeconds"] as number;
    expect(ea - eb).toBe(Math.round((Math.floor(3 * 1.25 * 10 + 0.5) / 10 / 24) * 3600) - Math.round((Math.floor(2.7 * 1.25 * 10 + 0.5) / 10 / 24) * 3600));
  });

  it("cache: 50 requests within 10 s cause one driver read; after 10 s a fresh read; an offline driver is gone within the cache time", async () => {
    await place(ids[0]!, north(2000));
    const before = driverReadCount();
    const heads = await sessions(50);
    const all = await Promise.all(heads.map((h, i) => eta(north(i * 5), h)));
    for (const r of all) expect(r.statusCode).toBe(200);
    expect(driverReadCount() - before).toBe(1);
    await database.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", ids[0]!).execute();
    later(10.5);
    const after = byCat(res200(await eta(NORRMALM, (await signIn(app, TEST_PHONES[1]!, "rider")).headers)))["economy"]!;
    expect(driverReadCount() - before).toBe(2);
    expect(after["etaSeconds"]).toBeNull();
  });

  it("all categories in one read: one driver read per uncached request, however many categories", async () => {
    const before = driverReadCount();
    const body = res200(await eta());
    expect(body.categories.length).toBeGreaterThanOrEqual(8);
    expect(driverReadCount() - before).toBe(1);
  });

  it("setting off: every category estimate with null, no driver read; the rider config says features.livePickupEta", async () => {
    await place(ids[0]!, north(2000));
    await setDispatch(null);
    const before = driverReadCount();
    const body = res200(await eta());
    for (const c of body.categories) expect(c).toEqual({ categoryId: c["categoryId"], etaSeconds: null, source: "estimate" });
    expect(driverReadCount()).toBe(before);
    const off = await call(app, "GET", "/rider/config?zoneId=Z001", rider);
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json().features.livePickupEta).toBe(false);
    await setDispatch(ON);
    expect((await call(app, "GET", "/rider/config?zoneId=Z001", rider)).json().features.livePickupEta).toBe(true);
  });

  it("timing fields come from the zone's setting and respect the ranges", async () => {
    let body = res200(await eta());
    expect([body.pollAfterSeconds, body.staleAfterSeconds]).toEqual([12, 30]);
    await setDispatch({ livePickupEta: { on: true, pollAfterSeconds: 20, staleAfterSeconds: 60, freshFixSeconds: 15 } });
    later(11);
    body = res200(await eta());
    expect([body.pollAfterSeconds, body.staleAfterSeconds]).toEqual([20, 60]);
    await place(ids[0]!, north(2000), { secondsAgo: 20 });
    later(11);
    await place(ids[0]!, north(2000), { secondsAgo: 20 });
    expect(byCat(res200(await eta()))["economy"]!["source"]).toBe("estimate"); // 20 s > freshFixSeconds 15
    await setDispatch({ livePickupEta: { on: true, pollAfterSeconds: 3, staleAfterSeconds: 500, freshFixSeconds: 5 } });
    later(11);
    body = res200(await eta());
    expect([body.pollAfterSeconds, body.staleAfterSeconds]).toEqual([12, 30]);
    await setDispatch({ livePickupEta: { on: true, pollAfterSeconds: 40, staleAfterSeconds: 30 } });
    expect([res200(await eta()).pollAfterSeconds, res200(await eta()).staleAfterSeconds]).toEqual([12, 30]); // stale must exceed poll
  });

  it("rate limit: the 21st call of a session in a minute is 429 with Retry-After; another session and other routes are unaffected", async () => {
    for (let i = 0; i < 20; i++) expect((await eta()).statusCode).toBe(200);
    const refused = await eta();
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ code: "rate_limited" });
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    expect(Number(refused.headers["retry-after"])).toBeLessThanOrEqual(60);
    const other = (await signIn(app, TEST_PHONES[1]!, "rider")).headers;
    expect((await eta(NORRMALM, other)).statusCode).toBe(200);
    expect((await call(app, "GET", `/rider/nearby-vehicles?lat=${NORRMALM.lat}&lng=${NORRMALM.lng}`, rider)).statusCode).toBe(200);
    expect((await call(app, "GET", "/rider/profile", rider)).statusCode).toBe(200);
    later(61);
    expect((await eta()).statusCode).toBe(200);
  });

  it("privacy: no driver id and no coordinates in the body, nothing about drivers in the request log", async () => {
    await place(ids[0]!, north(2000));
    const res = await eta();
    const text = res.body;
    for (const id of ids) expect(text).not.toContain(id);
    expect(text).not.toMatch(/driver|vehicle|plate|"lat"|"lng"|59\.3|18\.0|Eta\d|ETA \d/i);
    // A logging app: the request log carries nothing about drivers.
    const lines: string[] = [];
    const stream = new Writable({ write: (chunk, _enc, done) => (lines.push(String(chunk)), done()) });
    const logged = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: WORLD_JWT_SECRET }), logger: { stream }, db: database.db, clock: () => clock.now });
    const r = await logged.inject({ method: "GET", url: `/api/v1/rider/pickup-eta?lat=${NORRMALM.lat}&lng=${NORRMALM.lng}`, headers: rider });
    expect(r.statusCode).toBe(200);
    await logged.close();
    const log = lines.join("");
    for (const id of ids) expect(log).not.toContain(id);
    expect(log).not.toMatch(/"lat"|"lng"|Eta\d/);
  });

  it("admin save: the setting is checked on PUT (ranges, stale > poll, known keys); a valid one is stored", async () => {
    const owner = await adminSession(app, database.db, "super", { now: clock.now });
    const doc = { ...JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/dispatch_document.json`, "utf8")), zoneId: "Z005" };
    let version = 1;
    const put = (livePickupEta: unknown) => call(app, "PUT", "/admin/config/dispatch", owner.headers, { expectedVersion: version, zoneId: "Z005", document: { ...doc, livePickupEta } });
    for (const bad of [{ on: true, pollAfterSeconds: 4 }, { on: true, staleAfterSeconds: 121 }, { on: true, pollAfterSeconds: 30, staleAfterSeconds: 30 }, { on: "yes" }, { on: true, extra: 1 }, { on: true, freshFixSeconds: 14 }]) {
      const res = await put(bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json()).toMatchObject({ reason: "invalid_document" });
    }
    const ok = await put({ on: true, pollAfterSeconds: 10, staleAfterSeconds: 25, freshFixSeconds: 45 });
    expect(ok.statusCode, ok.body).toBe(200);
    version += 1;
  });

  it("auth and input: signed out 401, outside any zone 403 service_not_available, bad input 400", async () => {
    expect((await app.inject({ method: "GET", url: `/api/v1/rider/pickup-eta?lat=${NORRMALM.lat}&lng=${NORRMALM.lng}` })).statusCode).toBe(401);
    const out = await eta({ lat: 10, lng: 10 });
    expect(out.statusCode).toBe(403);
    expect(out.json()).toMatchObject({ reason: "service_not_available" });
    expect((await call(app, "GET", "/rider/pickup-eta?lat=91&lng=18", rider)).statusCode).toBe(400);
    expect((await call(app, "GET", "/rider/pickup-eta?lat=59.3", rider)).statusCode).toBe(400);
    expect((await call(app, "GET", "/rider/pickup-eta?lat=x&lng=18", rider)).statusCode).toBe(400);
  });

  it("load: 200 sessions polling every 12 s for a minute stay inside the time budget and the cache's read count", async () => {
    for (let i = 0; i < 4; i++) await place(ids[i]!, north(1000 + i * 700));
    const heads = await sessions(200);
    // One un-timed warm-up round (route, JIT, first driver read), then its cache entry expires; the count starts after it.
    expect((await Promise.all(heads.map((h, i) => eta(north((i % 40) * 50), h)))).every((r) => r.statusCode === 200)).toBe(true);
    later(12);
    // The work of one request whose drivers are already in the cache, in database statements.
    const statements = vi.spyOn(pg.Client.prototype, "query");
    onTestFinished(() => statements.mockRestore());
    await eta(north(0), heads[0]);
    statements.mockClear();
    await eta(north(50), heads[1]);
    const perRequest = statements.mock.calls.length;
    later(12);
    statements.mockClear();
    const before = driverReadCount();
    const times: number[] = [];
    for (let round = 0; round < 5; round++) {
      const results = await Promise.all(heads.map(async (h, i) => {
        const t = performance.now();
        const r = await eta(north((i % 40) * 50), h);
        times.push(performance.now() - t);
        return r.statusCode;
      }));
      expect(results.every((s) => s === 200)).toBe(true);
      later(12);
    }
    times.sort((x, y) => x - y);
    const p95 = times[Math.floor(times.length * 0.95)]!;
    // 5 rounds 12 s apart, cache 10 s: one read per round.
    expect(driverReadCount() - before).toBe(5);
    console.log(`pickup-eta load: ${times.length} requests, p50 ${times[Math.floor(times.length / 2)]!.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, driver reads ${driverReadCount() - before}`);
    // The guard that does not depend on the machine: 200 riders at once cost the same few statements each as one rider
    // alone (4), plus the shared driver read of each round.
    console.log(`pickup-eta load: ${perRequest} statements for one request alone, ${statements.mock.calls.length} for ${times.length}`);
    expect(perRequest).toBeLessThanOrEqual(4);
    expect(statements.mock.calls.length).toBeLessThanOrEqual(times.length * perRequest + 5 * 3);
    // Each sample is one of 200 requests in flight at once on one in-process event loop (app.inject), so it measures
    // mostly queueing behind the others, i.e. the runner's speed. Measured 2026-12-14…16: CI p95 250–513 ms over 24
    // runs (red only at 509.3 / 512.8 ms: movera-server runs 49922202671 and 49912365676, attempt 1, green on re-run);
    // locally 158–167 ms. The cache guard is the read count above, not the time: with the cache off it is 1000 reads
    // while p95 barely moves (238–269 ms locally). So 500 ms locally, 1000 ms (about 2x the worst CI p95) on CI.
    expect(p95).toBeLessThan(process.env.CI ? 1000 : 500);
  }, 120_000);
});

function res200(res: { statusCode: number; body: string; json: () => unknown }) {
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as { serverTime: string; pollAfterSeconds: number; staleAfterSeconds: number; categories: Array<Record<string, unknown>> };
}
