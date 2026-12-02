import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { readEnv } from "../../src/env.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * v0.18.196 (contract.json#sentry; owner 2026-12-02 "Yes, add Sentry", "Owner + support role"). Rule 36: fails on
 * main — there is no /telemetry/sentry-switch, no /admin/sentry/*, no sentry_settings / sentry_views (migration 0152).
 * The Sentry API is a fake fetch; no network.
 */
let database: TestDatabase;
let app: FastifyInstance;
let bare: FastifyInstance;
const clock = { now: new Date("2026-12-02T10:00:00Z") };
const SECRET = "test-secret-".padEnd(48, "x");
const calls: string[] = [];

const ISSUE = { id: "4501", shortId: "MOVERA-RIDER-1", title: "StateError: Bad state", culprit: "trip_sheet.dart", level: "error", status: "unresolved", count: "17", userCount: 3, firstSeen: "2026-12-01T09:00:00Z", lastSeen: "2026-12-02T09:00:00Z", project: { slug: "movera-rider" } };
const EVENT = {
  eventID: "ev1",
  dateCreated: "2026-12-02T09:00:00Z",
  title: "StateError: Bad state",
  platform: "dart",
  user: { id: "rdr_sentry1234" },
  tags: [{ key: "role", value: "rider" }, { key: "release", value: "1.4.0+52" }, { key: "os", value: "iOS 18.1" }, { key: "device", value: "iPhone15,2" }],
  entries: [
    { type: "exception", data: { values: [{ type: "StateError", value: "Bad state", stacktrace: { frames: [{ function: "build", filename: "trip_sheet.dart", lineNo: 10 }] } }] } },
    { type: "breadcrumbs", data: { values: [{ category: "navigation", message: "/trip" }] } },
  ],
};
const fakeSentry = (async (input: string | URL) => {
  const url = String(input);
  calls.push(url);
  const json = (body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...headers } });
  if (url.includes("/projects/houssem-baccari/movera-rider/issues/")) return json([ISSUE], { link: '<x>; rel="next"; results="true"; cursor="0:100:0"' });
  if (url.includes("/projects/houssem-baccari/movera-driver/issues/")) return json([]);
  if (url.endsWith("/organizations/houssem-baccari/issues/4501/")) return json(ISSUE);
  if (url.includes("/organizations/houssem-baccari/issues/4501/events/")) return json([EVENT]);
  return new Response("{}", { status: 404 });
}) as typeof fetch;

beforeAll(async () => {
  database = await freshDatabase();
  app = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: SECRET, SENTRY_API_TOKEN: "test-token-not-real" }), logger: false, db: database.db, clock: () => clock.now, sentryFetch: fakeSentry });
  bare = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: SECRET }), logger: false, db: database.db, clock: () => clock.now, sentryFetch: fakeSentry });
  await database.db.insertInto("riders").values({ rider_id: "rdr_sentry1234", phone: "+46701112233", first_name: "Anna", email: null }).execute();
});
afterAll(async () => {
  await app.close();
  await bare.close();
  await database.drop();
});

describe("GET /telemetry/sentry-switch (off means no send)", () => {
  it("is on by default for each app, no sign-in needed", async () => {
    for (const a of ["rider", "driver", "admin"]) {
      const res = await app.inject({ method: "GET", url: `/api/v1/telemetry/sentry-switch?app=${a}` });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ on: true });
    }
  });
  it("an unknown app is 400", async () => {
    expect((await app.inject({ method: "GET", url: "/api/v1/telemetry/sentry-switch?app=x" })).statusCode).toBe(400);
  });
  it("turning one app off answers on:false for that app only, audited; needs settings.publish", async () => {
    const support = await adminSession(app, database.db, "support", { now: clock.now });
    const denied = await app.inject({ method: "PUT", url: "/api/v1/admin/sentry/settings", headers: { ...support.headers, "content-type": "application/json" }, payload: { apps: { driver: false } } });
    expect(denied.statusCode).toBe(403);
    const sup = await adminSession(app, database.db, "super", { now: clock.now });
    const res = await app.inject({ method: "PUT", url: "/api/v1/admin/sentry/settings", headers: { ...sup.headers, "content-type": "application/json" }, payload: { apps: { driver: false } } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ configured: true, apps: { rider: true, driver: false, admin: true } });
    expect((await app.inject({ method: "GET", url: "/api/v1/telemetry/sentry-switch?app=driver" })).json()).toEqual({ on: false });
    expect((await app.inject({ method: "GET", url: "/api/v1/telemetry/sentry-switch?app=rider" })).json()).toEqual({ on: true });
    const row = await database.db.selectFrom("admin_audit").selectAll().where("action", "=", "sentry_settings.update").executeTakeFirst();
    expect(row).toBeDefined();
    await app.inject({ method: "PUT", url: "/api/v1/admin/sentry/settings", headers: { ...sup.headers, "content-type": "application/json" }, payload: { apps: { driver: true } } });
  });
});

describe("admin Sentry tab", () => {
  it("without SENTRY_API_TOKEN: configured false and the reads say sentry_not_configured (no call to Sentry)", async () => {
    const sup = await adminSession(bare, database.db, "super", { now: clock.now });
    expect((await bare.inject({ method: "GET", url: "/api/v1/admin/sentry/settings", headers: sup.headers })).json()).toMatchObject({ configured: false });
    calls.length = 0;
    const res = await bare.inject({ method: "GET", url: "/api/v1/admin/sentry/rider/issues", headers: sup.headers });
    expect(res.statusCode).toBe(503);
    expect(res.json().reason).toBe("sentry_not_configured");
    expect(calls).toEqual([]);
  });
  it("lists the issues of one app through the server (de.sentry.io, the app's project)", async () => {
    const viewer = await adminSession(app, database.db, "viewer", { now: clock.now });
    calls.length = 0;
    const res = await app.inject({ method: "GET", url: "/api/v1/admin/sentry/rider/issues", headers: viewer.headers });
    expect(res.statusCode).toBe(200);
    expect(calls[0]).toMatch(/^https:\/\/de\.sentry\.io\/api\/0\/projects\/houssem-baccari\/movera-rider\/issues\//);
    expect(res.json()).toEqual({
      items: [{ issueId: "4501", shortId: "MOVERA-RIDER-1", title: "StateError: Bad state", culprit: "trip_sheet.dart", level: "error", status: "unresolved", count: 17, userCount: 3, firstSeen: "2026-12-01T09:00:00.000Z", lastSeen: "2026-12-02T09:00:00.000Z" }],
      nextCursor: "0:100:0",
    });
    expect((await app.inject({ method: "GET", url: "/api/v1/admin/sentry/driver/issues", headers: viewer.headers })).json()).toEqual({ items: [], nextCursor: null });
  });
  it("needs an admin", async () => {
    expect((await app.inject({ method: "GET", url: "/api/v1/admin/sentry/rider/issues" })).statusCode).toBe(401);
  });
  it("an issue of another app's project is 404", async () => {
    const viewer = await adminSession(app, database.db, "viewer", { now: clock.now });
    expect((await app.inject({ method: "GET", url: "/api/v1/admin/sentry/driver/issues/4501", headers: viewer.headers })).statusCode).toBe(404);
  });
});

describe("the role gate and the view log", () => {
  const detail = async (role: "viewer" | "support" | "super" | "finance") => {
    const a = await adminSession(app, database.db, role, { now: clock.now });
    const res = await app.inject({ method: "GET", url: "/api/v1/admin/sentry/rider/issues/4501", headers: a.headers });
    expect(res.statusCode).toBe(200);
    return { body: res.json(), adminId: a.adminId as string };
  };
  it("a viewer sees Rider #1234 and never the name or phone; the view is logged revealed=false", async () => {
    const { body, adminId } = await detail("viewer");
    expect(body.issue.issueId).toBe("4501");
    const p = body.events[0].person;
    expect(p).toEqual({ role: "rider", subjectId: "rdr_sentry1234", label: "Rider #1234" });
    expect(JSON.stringify(body)).not.toContain("Anna");
    expect(JSON.stringify(body)).not.toContain("+4670");
    expect(body.events[0]).toMatchObject({ release: "1.4.0+52", os: "iOS 18.1", device: "iPhone15,2", frames: ["build (trip_sheet.dart:10)"], breadcrumbs: ["navigation /trip"] });
    const rows = await database.db.selectFrom("sentry_views").selectAll().where("admin_id", "=", adminId).execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ admin_role: "viewer", app: "rider", issue_id: "4501", revealed: false });
  });
  it("finance (not owner or support) does not see the name", async () => {
    const { body } = await detail("finance");
    expect(body.events[0].person.firstName).toBeUndefined();
  });
  for (const role of ["super", "support"] as const) {
    it(`${role} sees the first name and the phone; the view is logged revealed=true`, async () => {
      const { body, adminId } = await detail(role);
      expect(body.events[0].person).toEqual({ role: "rider", subjectId: "rdr_sentry1234", label: "Rider #1234", firstName: "Anna", phone: "+46701112233" });
      const rows = await database.db.selectFrom("sentry_views").selectAll().where("admin_id", "=", adminId).execute();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ admin_role: role, revealed: true });
      expect(rows[0]!.persons).toEqual(["rider:rdr_sentry1234"]);
    });
  }
});
