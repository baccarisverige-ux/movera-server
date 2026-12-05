import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { readEnv } from "../../src/env.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * v0.18.203 (contract.json#sentryTest.testCap + sentryTest.netErrors.permission; Fable post-merge review of v0.18.201,
 * owner 2026-12-05). Rule 36: fails on main — every caller inside the 10 minutes gets the testId (one event per running
 * app), and settings.publish alone may change "Send network errors".
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-05T10:00:00Z") };
const SECRET = "test-secret-".padEnd(48, "x");
const json = { "content-type": "application/json" };

beforeAll(async () => {
  database = await freshDatabase();
  app = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: SECRET }), logger: false, db: database.db, clock: () => clock.now });
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

// One caller per address (the switch has a per-address limit of 30 a minute).
const sw = async (a: string, n: number): Promise<Record<string, unknown>> => (await app.inject({ method: "GET", url: `/api/v1/telemetry/sentry-switch?app=${a}`, remoteAddress: `10.0.${Math.floor(n / 250)}.${n % 250}` })).json();
const poll = async (a: string, count: number, from = 0) => Promise.all(Array.from({ length: count }, (_, i) => sw(a, from + i)));

describe("v0.18.203 a test id reaches at most 10 distinct callers per app", () => {
  it("100 distinct callers inside the 10 minutes: 10 get the id; then none; other apps are counted apart", async () => {
    const sup = await adminSession(app, database.db, "super", { now: clock.now });
    await app.inject({ method: "PUT", url: "/api/v1/admin/sentry/settings", headers: { ...sup.headers, ...json }, payload: { apps: { rider: true, driver: true } } });
    const t = (await app.inject({ method: "POST", url: "/api/v1/admin/sentry/rider/test", headers: sup.headers })).json();
    const answers = await poll("rider", 100);
    expect(answers.every((x) => x.on === true)).toBe(true);
    expect(answers.filter((x) => x.testId === t.testId)).toHaveLength(10);
    expect(answers.filter((x) => "testId" in x)).toHaveLength(10);
    clock.now = new Date("2026-12-05T10:05:00Z");
    expect((await poll("rider", 20, 100)).filter((x) => "testId" in x)).toHaveLength(0);
    expect((await poll("driver", 5, 200)).filter((x) => "testId" in x)).toHaveLength(0);
    expect((await app.inject({ method: "GET", url: "/api/v1/admin/sentry/settings", headers: sup.headers })).json().tests).toEqual({ rider: t });
  });
  it("one caller polling 20 times gets the id every time and uses one slot", async () => {
    const sup = await adminSession(app, database.db, "super", { now: clock.now });
    const t = (await app.inject({ method: "POST", url: "/api/v1/admin/sentry/rider/test", headers: sup.headers })).json();
    for (let k = 0; k < 20; k++) expect((await sw("rider", 600)).testId).toBe(t.testId);
    // 9 slots are left: 9 of 20 other callers get it.
    expect((await poll("rider", 20, 610)).filter((x) => x.testId === t.testId)).toHaveLength(9);
    expect((await sw("rider", 600)).testId).toBe(t.testId);
  });
  it("a new press resets the count; the audit row is unchanged", async () => {
    const sup = await adminSession(app, database.db, "super", { now: clock.now });
    const res = await app.inject({ method: "POST", url: "/api/v1/admin/sentry/rider/test", headers: sup.headers });
    expect(res.statusCode).toBe(202);
    const t2 = res.json();
    const answers = await poll("rider", 50, 300);
    expect(answers.filter((x) => x.testId === t2.testId)).toHaveLength(10);
    expect(answers.filter((x) => "testId" in x)).toHaveLength(10);
    const rows = await database.db.selectFrom("admin_audit").select(["detail", "target_id"]).where("action", "=", "sentry_test.request").execute();
    expect(rows.find((r) => JSON.stringify(r.detail) === JSON.stringify({ app: "rider", testId: t2.testId }))?.target_id).toBe("rider");
    const td = (await app.inject({ method: "POST", url: "/api/v1/admin/sentry/driver/test", headers: sup.headers })).json();
    expect((await poll("driver", 15, 400)).filter((x) => x.testId === td.testId)).toHaveLength(10);
  });
  it("a caller whose app switch is off never gets the id and never uses a slot", async () => {
    const sup = await adminSession(app, database.db, "super", { now: clock.now });
    const t = (await app.inject({ method: "POST", url: "/api/v1/admin/sentry/rider/test", headers: sup.headers })).json();
    await app.inject({ method: "PUT", url: "/api/v1/admin/sentry/settings", headers: { ...sup.headers, ...json }, payload: { apps: { rider: false } } });
    expect((await poll("rider", 30, 700)).every((x) => x.on === false && !("testId" in x))).toBe(true);
    const row = await database.db.selectFrom("sentry_settings").select("rider_test_callers").where("id", "=", 1).executeTakeFirstOrThrow();
    expect(row.rider_test_callers).toEqual([]);
    await app.inject({ method: "PUT", url: "/api/v1/admin/sentry/settings", headers: { ...sup.headers, ...json }, payload: { apps: { rider: true } } });
    expect((await poll("rider", 12, 800)).filter((x) => x.testId === t.testId)).toHaveLength(10);
  });
});

describe("v0.18.203 \"Send network errors\" is super only", () => {
  it("a non-super save with a CHANGED netErrors leaves every other field in that request unsaved", async () => {
    const sup = await adminSession(app, database.db, "super", { now: clock.now });
    const before = (await app.inject({ method: "GET", url: "/api/v1/admin/sentry/settings", headers: sup.headers })).json();
    const config = await adminSession(app, database.db, "config", { now: clock.now });
    const res = await app.inject({ method: "PUT", url: "/api/v1/admin/sentry/settings", headers: { ...config.headers, ...json },
      payload: { apps: { rider: !before.apps.rider, driver: !before.apps.driver, admin: !before.apps.admin }, keepDays: before.keepDays === 45 ? 46 : 45, netErrors: { admin: !before.netErrors.admin } } });
    expect(res.statusCode).toBe(403);
    expect(res.json().reason).toBe("super_only");
    const after = (await app.inject({ method: "GET", url: "/api/v1/admin/sentry/settings", headers: sup.headers })).json();
    expect({ apps: after.apps, keepDays: after.keepDays, netErrors: after.netErrors }).toEqual({ apps: before.apps, keepDays: before.keepDays, netErrors: before.netErrors });
    expect(await database.db.selectFrom("admin_audit").select("audit_id").where("action", "=", "sentry_settings.update").where("admin_id", "=", config.adminId).execute()).toEqual([]);
  });
  it("config (settings.publish) cannot change netErrors: 403 super_only; nothing saved", async () => {
    const config = await adminSession(app, database.db, "config", { now: clock.now });
    const res = await app.inject({ method: "PUT", url: "/api/v1/admin/sentry/settings", headers: { ...config.headers, ...json }, payload: { netErrors: { rider: true } } });
    expect(res.statusCode).toBe(403);
    expect(res.json().reason).toBe("super_only");
    const both = await app.inject({ method: "PUT", url: "/api/v1/admin/sentry/settings", headers: { ...config.headers, ...json }, payload: { apps: { admin: true }, netErrors: { rider: true } } });
    expect(both.statusCode).toBe(403);
    const sup = await adminSession(app, database.db, "super", { now: clock.now });
    const now = (await app.inject({ method: "GET", url: "/api/v1/admin/sentry/settings", headers: sup.headers })).json();
    expect(now.netErrors).toEqual({ rider: false, driver: false, admin: false });
    expect(now.apps.admin).toBe(false);
  });
  it("config keeps the app switches and keepDays; an unchanged netErrors value is accepted", async () => {
    const config = await adminSession(app, database.db, "config", { now: clock.now });
    const ok = await app.inject({ method: "PUT", url: "/api/v1/admin/sentry/settings", headers: { ...config.headers, ...json }, payload: { apps: { admin: true }, keepDays: 30, netErrors: { rider: false } } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ apps: { admin: true }, keepDays: 30, netErrors: { rider: false, driver: false, admin: false } });
  });
  it("super changes netErrors (audited)", async () => {
    const sup = await adminSession(app, database.db, "super", { now: clock.now });
    const ok = await app.inject({ method: "PUT", url: "/api/v1/admin/sentry/settings", headers: { ...sup.headers, ...json }, payload: { netErrors: { driver: true } } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().netErrors).toEqual({ rider: false, driver: true, admin: false });
    const audit = await database.db.selectFrom("admin_audit").select("detail").where("action", "=", "sentry_settings.update").where("admin_id", "=", sup.adminId).executeTakeFirst();
    expect(JSON.stringify(audit?.detail)).toContain("netErrors");
  });
});
