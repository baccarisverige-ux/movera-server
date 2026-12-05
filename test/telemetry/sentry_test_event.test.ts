import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { readEnv } from "../../src/env.js";
import { readFileSync } from "node:fs";
import { relayTitle } from "../../src/telemetry/sentry.js";
import { ALLOWED_MESSAGES } from "../../src/telemetry/sentryAllow.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * v0.18.201 (contract.json#sentryTest; owner 2026-12-04, Rules plan/sentry-check-2026-12-04.md). Rule 36: fails on main —
 * there is no POST /admin/sentry/{app}/test, the switch answers only { on }, and there is no netErrors setting (migration 0154).
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-04T10:00:00Z") };
const SECRET = "test-secret-".padEnd(48, "x");
const json = { "content-type": "application/json" };
const contract = JSON.parse(readFileSync(new URL("../../contracts/contract.json", import.meta.url), "utf8")) as { sentryTest: { testMessage: string; netErrors: { kinds: Record<string, string> } } };

beforeAll(async () => {
  database = await freshDatabase();
  app = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: SECRET, SENTRY_API_TOKEN: "test-token-not-real", SENTRY_ORG: "test-org" }), logger: false, db: database.db, clock: () => clock.now, sentryFetch: (async () => new Response("[]", { status: 200 })) as typeof fetch });
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

const sw = async (a: string) => (await app.inject({ method: "GET", url: `/api/v1/telemetry/sentry-switch?app=${a}` })).json();

describe("v0.18.201 Send network errors setting", () => {
  it("defaults off per app; settings carry netErrors; the switch answers netErrors only while on", async () => {
    const sup = await adminSession(app, database.db, "super", { now: clock.now });
    const get = await app.inject({ method: "GET", url: "/api/v1/admin/sentry/settings", headers: sup.headers });
    expect(get.json()).toMatchObject({ netErrors: { rider: false, driver: false, admin: false } });
    const put = await app.inject({ method: "PUT", url: "/api/v1/admin/sentry/settings", headers: { ...sup.headers, ...json }, payload: { netErrors: { rider: true, driver: true } } });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ apps: { rider: false, driver: false, admin: false }, netErrors: { rider: true, driver: true, admin: false } });
    // The app switch is still off: no netErrors in the answer.
    expect(await sw("rider")).toEqual({ on: false });
    await app.inject({ method: "PUT", url: "/api/v1/admin/sentry/settings", headers: { ...sup.headers, ...json }, payload: { apps: { rider: true, admin: true } } });
    expect(await sw("rider")).toEqual({ on: true, netErrors: true });
    expect(await sw("admin")).toEqual({ on: true, netErrors: false });
    const audit = await database.db.selectFrom("admin_audit").select("detail").where("action", "=", "sentry_settings.update").orderBy("at", "desc").executeTakeFirst();
    expect(JSON.stringify(audit?.detail)).toContain("netErrors");
  });
  it("needs settings.publish to change", async () => {
    const support = await adminSession(app, database.db, "support", { now: clock.now });
    expect((await app.inject({ method: "PUT", url: "/api/v1/admin/sentry/settings", headers: { ...support.headers, ...json }, payload: { netErrors: { admin: true } } })).statusCode).toBe(403);
  });
});

describe("v0.18.201 POST /admin/sentry/{app}/test", () => {
  it("super only (support and finance are 403)", async () => {
    for (const role of ["support", "finance", "viewer"] as const) {
      const a = await adminSession(app, database.db, role, { now: clock.now });
      expect((await app.inject({ method: "POST", url: "/api/v1/admin/sentry/rider/test", headers: a.headers })).statusCode).toBe(403);
    }
    expect((await app.inject({ method: "POST", url: "/api/v1/admin/sentry/rider/test" })).statusCode).toBe(401);
  });
  it("409 sentry_switch_off while the app is off", async () => {
    const sup = await adminSession(app, database.db, "super", { now: clock.now });
    const res = await app.inject({ method: "POST", url: "/api/v1/admin/sentry/driver/test", headers: sup.headers });
    expect(res.statusCode).toBe(409);
    expect(res.json().reason).toBe("sentry_switch_off");
  });
  it("stores a one-shot request (202), audited; the switch carries testId until it expires after 10 minutes", async () => {
    const sup = await adminSession(app, database.db, "super", { now: clock.now });
    const res = await app.inject({ method: "POST", url: "/api/v1/admin/sentry/rider/test", headers: sup.headers });
    expect(res.statusCode).toBe(202);
    const t = res.json();
    expect(t).toEqual({ app: "rider", testId: expect.stringMatching(/^[0-9a-f]{16}$/), requestedAt: "2026-12-04T10:00:00.000Z", expiresAt: "2026-12-04T10:10:00.000Z" });
    expect(await sw("rider")).toEqual({ on: true, netErrors: true, testId: t.testId });
    expect(await sw("admin")).toEqual({ on: true, netErrors: false });
    const settings = await app.inject({ method: "GET", url: "/api/v1/admin/sentry/settings", headers: sup.headers });
    expect(settings.json().tests).toEqual({ rider: t });
    const row = await database.db.selectFrom("admin_audit").selectAll().where("action", "=", "sentry_test.request").executeTakeFirst();
    expect(row?.admin_id).toBe(sup.adminId);
    expect(JSON.stringify(row?.detail)).toContain(t.testId);
    // A newer request replaces the older one.
    clock.now = new Date("2026-12-04T10:05:00Z");
    const t2 = (await app.inject({ method: "POST", url: "/api/v1/admin/sentry/rider/test", headers: sup.headers })).json();
    expect(t2.testId).not.toBe(t.testId);
    expect((await sw("rider")).testId).toBe(t2.testId);
    clock.now = new Date("2026-12-04T10:15:00Z");
    expect(await sw("rider")).toEqual({ on: true, netErrors: true });
    const later = await adminSession(app, database.db, "super", { now: clock.now });
    expect((await app.inject({ method: "GET", url: "/api/v1/admin/sentry/settings", headers: later.headers })).json().tests).toEqual({});
  });
  it("the admin panel's own test works the same way (app admin)", async () => {
    const sup = await adminSession(app, database.db, "super", { now: clock.now });
    const t = (await app.inject({ method: "POST", url: "/api/v1/admin/sentry/admin/test", headers: sup.headers })).json();
    expect((await sw("admin")).testId).toBe(t.testId);
  });
});

describe("v0.18.201 allowlist: the six fixed texts", () => {
  it("the test text and the network-error texts are allowed messages and survive the relay", () => {
    const texts = [contract.sentryTest.testMessage, ...Object.values(contract.sentryTest.netErrors.kinds)];
    expect(texts).toHaveLength(6);
    for (const m of texts) {
      expect(ALLOWED_MESSAGES).toContain(m);
      expect(relayTitle(m)).toBe(m);
    }
  });
});
