import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { readEnv } from "../../src/env.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * v0.18.204 (contract.json#sentryTest.testCap + sentryTest.netErrors.permission; Fable post-merge review of v0.18.201,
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
const sw = async (a: string, n: number) => (await app.inject({ method: "GET", url: `/api/v1/telemetry/sentry-switch?app=${a}`, remoteAddress: `10.0.${Math.floor(n / 250)}.${n % 250}` })).json();
const poll = async (a: string, count: number, from = 0) => Promise.all(Array.from({ length: count }, (_, i) => sw(a, from + i)));

describe("v0.18.204 a test id reaches at most 3 switch answers per app", () => {
  it("100 apps polling inside the 10 minutes: at most 3 get the id; other apps are counted apart", async () => {
    const sup = await adminSession(app, database.db, "super", { now: clock.now });
    await app.inject({ method: "PUT", url: "/api/v1/admin/sentry/settings", headers: { ...sup.headers, ...json }, payload: { apps: { rider: true, driver: true } } });
    const t = (await app.inject({ method: "POST", url: "/api/v1/admin/sentry/rider/test", headers: sup.headers })).json();
    const answers = await poll("rider", 100);
    expect(answers.every((x) => x.on === true)).toBe(true);
    expect(answers.filter((x) => x.testId === t.testId)).toHaveLength(3);
    expect(answers.filter((x) => "testId" in x)).toHaveLength(3);
    // Still inside the 10 minutes: no more.
    clock.now = new Date("2026-12-05T10:05:00Z");
    expect((await poll("rider", 20, 100)).filter((x) => "testId" in x)).toHaveLength(0);
    // The driver app has its own count (no test for it yet).
    expect((await poll("driver", 5, 200)).filter((x) => "testId" in x)).toHaveLength(0);
    // The admin view still shows the request until it expires.
    expect((await app.inject({ method: "GET", url: "/api/v1/admin/sentry/settings", headers: sup.headers })).json().tests).toEqual({ rider: t });
  });
  it("a new press resets the count; the audit row is unchanged", async () => {
    const sup = await adminSession(app, database.db, "super", { now: clock.now });
    const res = await app.inject({ method: "POST", url: "/api/v1/admin/sentry/rider/test", headers: sup.headers });
    expect(res.statusCode).toBe(202);
    const t2 = res.json();
    const answers = await poll("rider", 50, 300);
    expect(answers.filter((x) => x.testId === t2.testId)).toHaveLength(3);
    expect(answers.filter((x) => "testId" in x)).toHaveLength(3);
    const row = await database.db.selectFrom("admin_audit").select(["detail", "target_id"]).where("action", "=", "sentry_test.request").orderBy("at", "desc").executeTakeFirst();
    expect(row?.target_id).toBe("rider");
    expect(row?.detail).toEqual({ app: "rider", testId: t2.testId });
    // A driver press counts for the driver only.
    const td = (await app.inject({ method: "POST", url: "/api/v1/admin/sentry/driver/test", headers: sup.headers })).json();
    expect((await poll("driver", 10, 400)).filter((x) => x.testId === td.testId)).toHaveLength(3);
    expect((await poll("rider", 5, 500)).filter((x) => "testId" in x)).toHaveLength(0);
  });
});

describe("v0.18.204 \"Send network errors\" is super only", () => {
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
