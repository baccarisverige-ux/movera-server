import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { readEnv } from "../../src/env.js";
import { CLEANUP_APP_TRACES, housekeepingHandlers } from "../../src/jobs/housekeeping.js";
import { routeTemplate, scrubTraceEvent, shortHash, topEvent, TRACES_PER_PERSON_PER_HOUR } from "../../src/telemetry/traces.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * v0.18.187 (contract.json#diagnosticTrace; owner 2026-11-29 "I want bug log for each functionality of both apps", a
 * trace_summary log line per trace and a global admin switch). Rule 36: fails on main — there is no /telemetry/traces,
 * no trace switch, no admin Bug traces, no app_traces table (migration 0147) and no cleanup_app_traces.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-11-29T10:00:00Z") };
const SECRET = "test-secret-".padEnd(48, "x");
let superAdmin: { headers: Record<string, string> };
const lines: Record<string, unknown>[] = [];

async function person(actor: "driver" | "rider", sub: string) {
  const sid = `sess-${actor}-${sub}`;
  await database.db
    .insertInto("auth_sessions")
    .values({ session_id: sid, actor, subject_id: sub, expires_at: new Date("2027-01-01T00:00:00Z"), revoked_at: null, revoked_reason: null, user_agent: null, ip: null, created_at: clock.now, last_refresh_at: null })
    .execute();
  return { authorization: `Bearer ${signAccessToken({ sub, actor, sid, zones: ["Z001"] }, SECRET, 3600, clock.now)}` };
}

beforeAll(async () => {
  database = await freshDatabase();
  const stream = { write: (s: string) => lines.push(JSON.parse(s)) };
  app = await buildApp({
    env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: SECRET }),
    logger: { level: "info", stream } as never,
    db: database.db,
    clock: () => clock.now,
  });
  superAdmin = await adminSession(app, database.db, "super", { now: clock.now });
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

const ev = (a: string, n: string, f: Record<string, unknown> = {}, m = 1000) => ({ t: "2026-11-29T09:59:59Z", m, a, n, f });
const send = (headers: Record<string, string> | null, payload: unknown) =>
  app.inject({ method: "POST", url: "/api/v1/telemetry/traces", headers: { "content-type": "application/json", ...(headers ?? {}) }, payload: payload as never });

describe("the trace scrubber (server side, fixtures/diagnostic_trace.json)", () => {
  const fixture = JSON.parse(readFileSync(new URL("../../contracts/fixtures/diagnostic_trace.json", import.meta.url), "utf8")) as {
    cases: { name: string; in: Record<string, unknown>; out: { a: string; n: string; f: Record<string, unknown> } | null }[];
  };
  for (const c of fixture.cases) {
    it(c.name, () => {
      const got = scrubTraceEvent({ t: "2026-11-29T10:00:00Z", m: 5, ...c.in });
      if (c.out === null) return expect(got).toBeNull();
      const f = { ...c.out.f };
      if (f["tripId"] === "h:HASH") f["tripId"] = shortHash(String((c.in["f"] as Record<string, unknown>)["tripId"]));
      expect(got).toEqual({ t: "2026-11-29T10:00:00Z", m: 5, a: c.out.a, n: c.out.n, f });
    });
  }
  it("route templates keep v1 and drop ids, host and query", () => {
    expect(routeTemplate("https://x.y/api/v1/rider/trips/123/stops?a=1")).toBe("/api/v1/rider/trips/:id/stops");
  });
  it("top = first error or suspicious event, else the last", () => {
    expect(topEvent([{ a: "app", n: "resumed" }, { a: "trace", n: "suspicious" }, { a: "net", n: "error" }])).toBe("trace.suspicious");
    expect(topEvent([{ a: "app", n: "resumed" }, { a: "screen", n: "shown" }])).toBe("screen.shown");
  });
});

describe("POST /telemetry/traces", () => {
  it("stores a scrubbed trace for a signed-in driver and writes one trace_summary line with no PII", async () => {
    const driver = await person("driver", "drv_trace1");
    lines.length = 0;
    const res = await send(driver, {
      app: "driver",
      platform: "ios",
      appVersion: "1.0.0+7",
      reason: "suspicious",
      detail: "radar_on_no_tap",
      events: [ev("app", "resumed"), ev("sound", "play", { file: "radar_on_clean.mp3", caller: "OnlineSwitchSound", riderPhone: "+46701740608" }, 2200), ev("trace", "suspicious", { kind: "radar_on_no_tap", sinceResumeMs: 1200 }, 2201), ev("gps", "fix", { lat: 59.3 })],
    });
    expect(res.statusCode).toBe(202);
    const row = await database.db.selectFrom("app_traces").selectAll().where("subject_id", "=", "drv_trace1").executeTakeFirstOrThrow();
    expect(row.reason).toBe("suspicious");
    expect(row.event_count).toBe(3);
    expect(JSON.stringify(row.events)).not.toContain("4670");
    const summary = lines.filter((l) => l["msg"] === "trace_summary");
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({ app: "driver", person: shortHash("driver:drv_trace1"), trigger: "suspicious", top: "radar_on_no_tap", count: 3 });
    expect(JSON.stringify(summary[0])).not.toContain("drv_trace1");
  });

  it("without a token: 202 and nothing stored; a bad reason is 400", async () => {
    const before = (await database.db.selectFrom("app_traces").select("trace_id").execute()).length;
    expect((await send(null, { app: "rider", reason: "error", events: [ev("app", "start")] })).statusCode).toBe(202);
    expect((await database.db.selectFrom("app_traces").select("trace_id").execute()).length).toBe(before);
    expect((await send(await person("rider", "rdr_bad"), { app: "rider", reason: "panic", events: [] })).statusCode).toBe(400);
    expect((await send(superAdmin.headers, { app: "rider", reason: "error", events: [] })).statusCode).toBe(403);
  });

  it("stores at most 30 per person and hour", async () => {
    const rider = await person("rider", "rdr_many");
    for (let i = 0; i < TRACES_PER_PERSON_PER_HOUR + 3; i++) expect((await send(rider, { app: "rider", reason: "switch", events: [ev("app", "paused")] })).statusCode).toBe(202);
    expect((await database.db.selectFrom("app_traces").select("trace_id").where("subject_id", "=", "rdr_many").execute()).length).toBe(TRACES_PER_PERSON_PER_HOUR);
  });
});

describe("switches and settings", () => {
  it("per-person switch: off by default, on for defaultHours, then off; the app reads it", async () => {
    const rider = await person("rider", "rdr_sw");
    const read = async () => (await app.inject({ method: "GET", url: "/api/v1/telemetry/trace-switch", headers: rider })).json();
    expect(await read()).toEqual({ enabled: true, on: false, until: null, everyMinutes: 10 });
    const on = await app.inject({ method: "PUT", url: "/api/v1/admin/traces/switches/rider/rdr_sw", headers: { ...superAdmin.headers, "content-type": "application/json" }, payload: {} });
    expect(on.statusCode).toBe(200);
    expect(on.json()).toEqual({ actor: "rider", subjectId: "rdr_sw", on: true, until: "2026-11-30T10:00:00.000Z" });
    expect(await read()).toMatchObject({ on: true, until: "2026-11-30T10:00:00.000Z" });
    const audit = await database.db.selectFrom("admin_audit").select("action").where("target_id", "=", "rdr_sw").execute();
    expect(audit.map((a) => a.action)).toContain("trace_switch.on");
    expect((await app.inject({ method: "DELETE", url: "/api/v1/admin/traces/switches/rider/rdr_sw", headers: superAdmin.headers })).json().on).toBe(false);
    expect((await read()).on).toBe(false);
  });

  it("the global switch off: the app hears enabled false and nothing is stored", async () => {
    const put = (payload: unknown) => app.inject({ method: "PUT", url: "/api/v1/admin/traces/settings", headers: { ...superAdmin.headers, "content-type": "application/json" }, payload: payload as never });
    expect((await put({ keepDays: 31 })).statusCode).toBe(400);
    expect((await put({ enabled: false, everyMinutes: 5 })).json()).toEqual({ enabled: false, keepDays: 30, everyMinutes: 5, defaultHours: 24 });
    const driver = await person("driver", "drv_off");
    expect((await app.inject({ method: "GET", url: "/api/v1/telemetry/trace-switch", headers: driver })).json()).toMatchObject({ enabled: false, on: false, everyMinutes: 5 });
    expect((await send(driver, { app: "driver", reason: "error", events: [ev("app", "start")] })).statusCode).toBe(202);
    expect(await database.db.selectFrom("app_traces").select("trace_id").where("subject_id", "=", "drv_off").execute()).toHaveLength(0);
    await put({ enabled: true, everyMinutes: 10 });
  });
});

describe("admin Bug traces", () => {
  it("lists newest first with filters and returns the timeline", async () => {
    const page = (await app.inject({ method: "GET", url: "/api/v1/admin/traces?app=driver&reason=suspicious", headers: superAdmin.headers })).json();
    expect(page.items.length).toBeGreaterThan(0);
    const first = page.items[0];
    expect(first).toMatchObject({ app: "driver", reason: "suspicious", subjectId: "drv_trace1", person: shortHash("driver:drv_trace1") });
    const one = (await app.inject({ method: "GET", url: `/api/v1/admin/traces/${first.traceId}`, headers: superAdmin.headers })).json();
    expect(one.events.map((e: { a: string; n: string }) => `${e.a}.${e.n}`)).toEqual(["app.resumed", "sound.play", "trace.suspicious"]);
    expect((await app.inject({ method: "GET", url: "/api/v1/admin/traces", headers: {} })).statusCode).toBe(401);
  });

  it("cleanup_app_traces removes traces older than keepDays", async () => {
    await database.db.updateTable("app_traces").set({ received_at: new Date("2026-10-01T00:00:00Z") }).where("subject_id", "=", "rdr_many").execute();
    await database.db.transaction().execute((trx) => housekeepingHandlers[CLEANUP_APP_TRACES]!(trx, { firedAt: clock.now } as never));
    expect(await database.db.selectFrom("app_traces").select("trace_id").where("subject_id", "=", "rdr_many").execute()).toHaveLength(0);
    expect((await database.db.selectFrom("app_traces").select("trace_id").where("subject_id", "=", "drv_trace1").execute()).length).toBe(1);
  });
});
