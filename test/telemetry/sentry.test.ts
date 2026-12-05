import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { readEnv } from "../../src/env.js";
import { readFileSync } from "node:fs";
import { CLEANUP_SENTRY_VIEWS, housekeepingHandlers } from "../../src/jobs/housekeeping.js";
import { scrubExceptionValue, scrubText, scrubValue } from "../../src/telemetry/sentryScrub.js";
import { relayTitle } from "../../src/telemetry/sentry.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * v0.18.196 (contract.json#sentry; owner 2026-12-02 "Yes, add Sentry", "Owner + support role"). Rule 36: fails on
 * main — there is no /telemetry/sentry-switch, no /admin/sentry/*, no sentry_settings / sentry_views (migration 0153).
 * The Sentry API is a fake fetch; no network.
 */
let database: TestDatabase;
let app: FastifyInstance;
let bare: FastifyInstance;
const clock = { now: new Date("2026-12-02T10:00:00Z") };
const SECRET = "test-secret-".padEnd(48, "x");
const calls: string[] = [];

const ISSUE = { id: "4501", shortId: "MOVERA-RIDER-1", title: "StateError: Bad state for anna@example.se", culprit: "trip_sheet.dart", level: "error", status: "unresolved", count: "17", userCount: 3, firstSeen: "2026-12-01T09:00:00Z", lastSeen: "2026-12-02T09:00:00Z", project: { slug: "movera-rider" } };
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
  if (url.includes("/projects/test-org/movera-rider/issues/")) return json([ISSUE], { link: '<x>; rel="next"; results="true"; cursor="0:100:0"' });
  if (url.includes("/projects/test-org/movera-driver/issues/")) return json([]);
  if (url.endsWith("/organizations/test-org/issues/4501/")) return json(ISSUE);
  if (url.includes("/organizations/test-org/issues/4501/events/")) return json([EVENT]);
  return new Response("{}", { status: 404 });
}) as typeof fetch;

beforeAll(async () => {
  database = await freshDatabase();
  app = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: SECRET, SENTRY_API_TOKEN: "test-token-not-real", SENTRY_ORG: "test-org" }), logger: false, db: database.db, clock: () => clock.now, sentryFetch: fakeSentry });
  // A token without SENTRY_ORG is "not configured" too (the org is set by env only).
  bare = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: SECRET, SENTRY_API_TOKEN: "test-token-not-real" }), logger: false, db: database.db, clock: () => clock.now, sentryFetch: fakeSentry });
  await database.db.insertInto("riders").values({ rider_id: "rdr_sentry1234", phone: "+46701112233", first_name: "Anna", email: null }).execute();
});
afterAll(async () => {
  await app.close();
  await bare.close();
  await database.drop();
});

describe("GET /telemetry/sentry-switch (off means no send)", () => {
  it("is OFF by default for each app (until the owner turns it on), no sign-in needed", async () => {
    for (const a of ["rider", "driver", "admin"]) {
      const res = await app.inject({ method: "GET", url: `/api/v1/telemetry/sentry-switch?app=${a}` });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ on: false });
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
    const res = await app.inject({ method: "PUT", url: "/api/v1/admin/sentry/settings", headers: { ...sup.headers, "content-type": "application/json" }, payload: { apps: { rider: true }, keepDays: 30 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ configured: true, apps: { rider: true, driver: false, admin: false }, keepDays: 30, netErrors: { rider: false, driver: false, admin: false }, tests: {} });
    expect((await app.inject({ method: "GET", url: "/api/v1/telemetry/sentry-switch?app=driver" })).json()).toEqual({ on: false });
    expect((await app.inject({ method: "GET", url: "/api/v1/telemetry/sentry-switch?app=rider" })).json()).toEqual({ on: true, netErrors: false });
    const row = await database.db.selectFrom("admin_audit").selectAll().where("action", "=", "sentry_settings.update").executeTakeFirst();
    expect(row).toBeDefined();
    await app.inject({ method: "PUT", url: "/api/v1/admin/sentry/settings", headers: { ...sup.headers, "content-type": "application/json" }, payload: { keepDays: 90 } });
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
    expect(calls[0]).toMatch(/^https:\/\/de\.sentry\.io\/api\/0\/projects\/test-org\/movera-rider\/issues\//);
    expect(res.json()).toEqual({
      items: [{ issueId: "4501", shortId: "MOVERA-RIDER-1", title: "StateError: [message removed]", culprit: "trip_sheet.dart", level: "error", status: "unresolved", count: 17, userCount: 3, firstSeen: "2026-12-01T09:00:00.000Z", lastSeen: "2026-12-02T09:00:00.000Z" }],
      nextCursor: "0:100:0",
    });
    expect((await app.inject({ method: "GET", url: "/api/v1/admin/sentry/driver/issues?view=open", headers: viewer.headers })).json()).toEqual({ items: [], nextCursor: null });
    // Only an admin opening the list is logged (view=open), not the automatic refresh.
    const rows = await database.db.selectFrom("sentry_views").selectAll().where("admin_id", "=", viewer.adminId).execute();
    expect(rows.map((r) => [r.app, r.issue_id, r.revealed])).toEqual([["driver", "list", false]]);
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
    expect(body.events[0]).toMatchObject({ release: "1.4.0+52", os: "iOS 18.1", device: "iPhone15,2", frames: ["build (trip_sheet.dart:10)"], breadcrumbs: ["navigation"] });
    expect(body.issue.title).toBe("StateError: [message removed]");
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

describe("round 2 (Fable 2026-12-02)", () => {
  const fx = JSON.parse(readFileSync(new URL("../../contracts/fixtures/sentry_scrub.json", import.meta.url), "utf8")) as {
    cases: { in: string; out: string }[]; values: { in: unknown; out: unknown }[]; exceptions: { type: string; value: string; out: string }[];
  };
  for (const c of fx.cases) it(`scrub: ${c.in}`, () => expect(scrubText(c.in)).toBe(c.out));
  it("scrub: a string over 8192 characters is cut with [truncated]; 8 KB of hostile text scrubs fast", () => {
    // Scrub first, then cut at a space (never inside an e-mail or phone); no space = all of it goes.
    expect(scrubText("a".repeat(9000))).toBe("[truncated]");
    const cut = scrubText(`${"w ".repeat(4094)}anna@example.se`);
    expect(cut.endsWith("[truncated]") && !cut.includes("anna")).toBe(true);
    const t1 = performance.now();
    scrubText("/".repeat(65536) + "?q=Anna");
    expect(performance.now() - t1).toBeLessThan(50);
    for (const s of ["a".repeat(8192), "0-".repeat(4096), "a: ".repeat(2730), "aaa.".repeat(2048), "{".repeat(8192)]) {
      const t0 = performance.now();
      scrubText(s);
      expect(performance.now() - t0).toBeLessThan(200);
    }
  });
  it("scrub: deep values and exception values", () => {
    for (const v of fx.values) expect(scrubValue(v.in)).toEqual(v.out);
    for (const e of fx.exceptions) expect(scrubExceptionValue(e.type, e.value)).toBe(e.out);
  });
  it("support limited to another zone sees the label only; revealed=false", async () => {
    const support = await adminSession(app, database.db, "support", { now: clock.now, zoneIds: ["Z999"] });
    const res = await app.inject({ method: "GET", url: "/api/v1/admin/sentry/rider/issues/4501", headers: support.headers });
    expect(res.json().events[0].person).toEqual({ role: "rider", subjectId: "rdr_sentry1234", label: "Rider #1234" });
    const row = await database.db.selectFrom("sentry_views").selectAll().where("admin_id", "=", support.adminId).executeTakeFirstOrThrow();
    expect(row.revealed).toBe(false);
  });
  it("GET /admin/sentry/views: the log, newest first, needs audit.read", async () => {
    const viewer = await adminSession(app, database.db, "viewer", { now: clock.now });
    expect((await app.inject({ method: "GET", url: "/api/v1/admin/sentry/views", headers: viewer.headers })).statusCode).toBe(403);
    const sup = await adminSession(app, database.db, "super", { now: clock.now });
    const res = await app.inject({ method: "GET", url: "/api/v1/admin/sentry/views?limit=200", headers: sup.headers });
    expect(res.statusCode).toBe(200);
    expect(res.json().items.length).toBeGreaterThan(3);
    expect(res.json().items[0]).toHaveProperty("revealed");
  });
  it("cleanup_sentry_views removes rows older than keep_days (default 90)", async () => {
    await database.db.insertInto("sentry_views").values({ admin_id: "old", admin_role: "viewer", app: "rider", issue_id: "1", persons: "[]", revealed: false, viewed_at: new Date("2026-08-01T00:00:00Z") }).execute();
    await database.db.transaction().execute((trx) => housekeepingHandlers[CLEANUP_SENTRY_VIEWS]!(trx, { firedAt: clock.now } as never));
    expect(await database.db.selectFrom("sentry_views").select("view_id").where("admin_id", "=", "old").execute()).toHaveLength(0);
    expect((await database.db.selectFrom("sentry_views").select("view_id").execute()).length).toBeGreaterThan(0);
  });
  it("the switch is rate-limited per address (30 a minute)", async () => {
    let last = 0;
    for (let i = 0; i < 32; i++) last = (await bare.inject({ method: "GET", url: "/api/v1/telemetry/sentry-switch?app=rider", remoteAddress: "10.9.9.9" })).statusCode;
    expect(last).toBe(429);
  });
});

describe("round 5 (Fable): allowlist on the relay", () => {
  const adv = JSON.parse(readFileSync(new URL("../../contracts/fixtures/sentry_adversarial.json", import.meta.url), "utf8")) as { cases: { text: string; needles: string[] }[] };
  it("relayTitle keeps the type and fixed safe texts only", () => {
    expect(relayTitle("StateError: Bad state for Anna")).toBe("StateError: [message removed]");
    expect(relayTitle("Null check operator used on a null value")).toBe("Null check operator used on a null value");
    expect(relayTitle("FormatException: Bad state: No element")).toBe("FormatException: Bad state: No element");
    expect(relayTitle("Anna Svensson")).toBe("[message removed]");
    expect(relayTitle("App Hanging: App hanging for at least 2000 ms (Anna)")).toBe("App Hanging: [message removed]");
  });
  it("route templates keep only known segments; other segments are :x", async () => {
    const { pathTemplate } = await import("../../src/telemetry/sentryAllow.js");
    expect(pathTemplate("https://api.movera.se/api/v1/riders/rdr_1/trips?q=Anna")).toBe("/api/v1/riders/:x/trips");
    expect(pathTemplate("/places/anna/svensson")).toBe("/places/:x/:x");
  });
  it("no adversarial text from the Sentry API reaches an admin (list + detail; the viewer's label, not our own person data)", async () => {
    const hostile = (async (input: string | URL) => {
      const url = String(input);
      const texts = adv.cases.map((c) => c.text);
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
      const issue = (i: number) => ({ id: String(9000 + i), shortId: texts[i], title: i === 3 ? `App Hanging: ${texts[i]}` : `StateError: ${texts[i]}`, culprit: texts[i], level: i === 4 ? texts[i] : "error", status: i === 5 ? texts[i] : "unresolved", count: "1", userCount: 1, firstSeen: "2026-12-01T09:00:00Z", lastSeen: "2026-12-02T09:00:00Z", project: { slug: "movera-rider" } });
      if (url.includes("/projects/test-org/movera-rider/issues/")) return json(texts.map((_, i) => issue(i)));
      if (url.endsWith("/organizations/test-org/issues/9000/")) return json(issue(0));
      if (url.includes("/organizations/test-org/issues/9000/events/"))
        return json(texts.map((t, i) => ({
          eventID: i === 1 ? t : `e${i}`, dateCreated: "2026-12-02T09:00:00Z", title: t, message: t, platform: i === 2 ? t : "dart", level: t, release: t,
          user: { id: "rdr_sentry1234" }, tags: [{ key: "role", value: "rider" }, { key: "os", value: t }, { key: "device", value: t }],
          entries: [
            { type: "exception", data: { values: [{ type: "StateError", value: t, stacktrace: { frames: [{ function: t, filename: "pickup_screen.dart", lineNo: 42 }] } }] } },
            { type: "breadcrumbs", data: { values: [{ category: "console", message: t, data: { arguments: [t] } }, { category: "navigation", data: { from: t, to: t } }, { category: "http", data: { method: "GET", url: `https://x/riders/${t}?q=${t}`, status_code: 500 } }] } },
          ],
        })));
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const relay = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: SECRET, SENTRY_API_TOKEN: "test-token-not-real", SENTRY_ORG: "test-org" }), logger: false, db: database.db, clock: () => clock.now, sentryFetch: hostile });
    const sup = await adminSession(relay, database.db, "viewer", { now: clock.now });
    const list = await relay.inject({ method: "GET", url: "/api/v1/admin/sentry/rider/issues", headers: sup.headers });
    const detail = await relay.inject({ method: "GET", url: "/api/v1/admin/sentry/rider/issues/9000", headers: sup.headers });
    await relay.close();
    expect(list.statusCode).toBe(200);
    expect(detail.statusCode).toBe(200);
    const shown = list.body + detail.body;
    for (const c of adv.cases) for (const n of c.needles) expect(shown.includes(n) || shown.includes(JSON.stringify(n).slice(1, -1)), `leaked: ${n}`).toBe(false);
    expect(detail.body).toContain("pickup_screen.dart:42");
  });
});
