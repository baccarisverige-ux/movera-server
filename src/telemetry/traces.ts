import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { audit } from "../admin/audit.js";
import { authenticate, authenticateAdmin, type Principal } from "../auth/guard.js";
import { contract } from "../contract/contract.js";
import type { Db, Executor } from "../db/db.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { deviceHash } from "./errors.js";

/**
 * v0.18.193 (contract.json#diagnosticTrace; owner 2026-11-29 "Could u add log in different area all kind to find bugs?",
 * "I want bug log for each functionality of both apps"): the apps' diagnostic traces (the bug log). POST
 * /telemetry/traces stores a scrubbed trace (rider or driver token only); GET /telemetry/trace-switch tells the app
 * whether the global switch is on and whether tracing is on for that person; the admin reads traces, switches tracing
 * on or off per person and changes the settings. One `trace_summary` log line per stored trace (no PII).
 */
type TraceContract = {
  bufferSize: number;
  maxFieldsPerEvent: number;
  maxBodyBytes: number;
  tokenPattern: string;
  areas: Record<string, string[]>;
  triggers: Record<string, string>;
};
export const TRACE = (contract as unknown as { diagnosticTrace: TraceContract }).diagnosticTrace;
/** Stored traces per person and hour (contract.json#diagnosticTrace.limits). */
export const TRACES_PER_PERSON_PER_HOUR = 30;
export const TRACE_DEFAULTS = { enabled: true, apps: { driver: true, rider: true, admin: true }, keepDays: 30, everyMinutes: 10, defaultHours: 24 } as const;
export type TraceApp = "driver" | "rider" | "admin";
/** enabled = the master switch; apps = one switch per app (owner: "clear separation for each app and admin panel"). */
export type TraceSettings = { enabled: boolean; apps: Record<TraceApp, boolean>; keepDays: number; everyMinutes: number; defaultHours: number };
export const traceOnFor = (s: TraceSettings, app: TraceApp) => s.enabled && s.apps[app];

const FIELD_KEYS = new Set([
  "source", "route", "method", "status", "ms", "file", "caller", "state", "kind", "sound", "by", "reasonCode", "category", "count",
  "index", "granted", "on", "type", "tripId", "offerId", "result", "code", "sinceResumeMs", "app",
]);
const HASHED_KEYS = new Set(["tripId", "offerId"]);
const TOKEN = new RegExp(TRACE.tokenPattern);
const NAME = /^[a-z][a-z0-9_]{0,39}$/;
const HASHED = /^h:[0-9a-f]{8}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

/** h: + the first 8 hex of sha-256 (the same on the phone, so one trip lines up inside a trace). */
export const shortHash = (value: string): string => `h:${createHash("sha256").update(value).digest("hex").slice(0, 8)}`;

/** A URL or path as a route template: no scheme, host or query; a segment with a digit (6+ chars), all digits or an id with _ (8+ chars) = :id. */
export function routeTemplate(raw: string): string {
  let path = raw.replace(/^[a-z]+:\/\/[^/]+/i, "").split("?")[0]!.split("#")[0]!;
  path = path
    .split("/")
    .map((seg) => (/^\d+$/.test(seg) || (seg.length >= 6 && /\d/.test(seg)) || (seg.length >= 8 && seg.includes("_")) ? ":id" : seg))
    .join("/");
  return path.slice(0, 48);
}

function badValue(value: string): boolean {
  if (value.includes("@")) return true;
  const digits = value.replace(/\D/g, "").length;
  if (/^[+\d\s().-]+$/.test(value) && digits >= 8 && digits <= 15) return true;
  if (/^-?\d{1,3}\.\d{4,}$/.test(value)) return true;
  return !TOKEN.test(value);
}

/** One event through the allow-list; null = dropped (unknown area or name). */
export function scrubTraceEvent(raw: unknown): { t: string; m: number; a: string; n: string; f: Record<string, string | number | boolean> } | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  const area = typeof e["a"] === "string" ? e["a"] : "";
  const name = typeof e["n"] === "string" ? e["n"] : "";
  const names = TRACE.areas[area];
  if (names === undefined || !NAME.test(name) || !names.includes(name)) return null;
  const f: Record<string, string | number | boolean> = {};
  const fields = e["f"] !== null && typeof e["f"] === "object" && !Array.isArray(e["f"]) ? (e["f"] as Record<string, unknown>) : {};
  for (const [key, value] of Object.entries(fields)) {
    if (Object.keys(f).length >= TRACE.maxFieldsPerEvent) break;
    if (!FIELD_KEYS.has(key)) continue;
    if (typeof value === "boolean") f[key] = value;
    else if (typeof value === "number" && Number.isInteger(value) && Math.abs(value) < 10_000_000) f[key] = value;
    else if (typeof value === "string") {
      if (HASHED_KEYS.has(key)) {
        if (HASHED.test(value)) f[key] = value;
        else if (!badValue(value)) f[key] = shortHash(value);
        continue;
      }
      if (key === "route" && /[\s,@]/.test(value)) continue; // an address or e-mail is dropped whole
      const v = key === "route" ? routeTemplate(value) : value;
      if (!badValue(v)) f[key] = v;
    }
  }
  const t = typeof e["t"] === "string" && ISO_TIME.test(e["t"]) ? e["t"] : new Date(0).toISOString();
  const m = typeof e["m"] === "number" && Number.isInteger(e["m"]) && e["m"] >= 0 ? e["m"] : 0;
  return { t, m, a: area, n: name, f };
}

export type TraceEvent = NonNullable<ReturnType<typeof scrubTraceEvent>>;

export function scrubTraceEvents(raw: unknown): TraceEvent[] {
  if (!Array.isArray(raw)) return [];
  const out: TraceEvent[] = [];
  for (const e of raw.slice(-TRACE.bufferSize)) {
    const clean = scrubTraceEvent(e);
    if (clean !== null) out.push(clean);
  }
  return out;
}

/** The trace_summary "top": the first error or suspicious event (area.name), else the last event; null when empty. */
export function topEvent(events: { a: string; n: string }[]): string | null {
  const hit = events.find((e) => (e.a === "net" && e.n === "error") || (e.a === "trace" && e.n === "suspicious"));
  const pick = hit ?? events[events.length - 1];
  return pick === undefined ? null : `${pick.a}.${pick.n}`;
}

export async function readTraceSettings(ex: Executor): Promise<TraceSettings> {
  const row = await ex.selectFrom("trace_settings").selectAll().where("id", "=", 1).executeTakeFirst();
  if (row === undefined) return { ...TRACE_DEFAULTS, apps: { ...TRACE_DEFAULTS.apps } };
  return { enabled: row.enabled, apps: { driver: row.driver_on, rider: row.rider_on, admin: row.admin_on }, keepDays: row.keep_days, everyMinutes: row.every_minutes, defaultHours: row.default_hours };
}

/** Housekeeping (cleanup_app_traces): traces older than keepDays (at most 30) and switches past until. */
export async function purgeOldTraces(ex: Executor, now: Date, limit: number): Promise<number> {
  const { keepDays } = await readTraceSettings(ex);
  const cut = new Date(now.getTime() - Math.min(30, Math.max(1, keepDays)) * 24 * 3600 * 1000);
  const old = ex.selectFrom("app_traces").select("trace_id").where("received_at", "<", cut).limit(limit);
  const gone = await ex.deleteFrom("app_traces").where("received_at", "<", cut).where("trace_id", "in", old).executeTakeFirst();
  await ex.deleteFrom("trace_switches").where("until", "<", now).execute();
  return Number(gone.numDeletedRows);
}

const TraceBody = z.object({
  app: z.enum(["driver", "rider", "admin"]),
  platform: z.enum(["android", "ios", "web"]).optional(),
  appVersion: z.string().max(40).optional(),
  reason: z.enum(["error", "suspicious", "switch"]),
  detail: z.string().max(48).optional(),
  events: z.array(z.unknown()).max(TRACE.bufferSize),
});
const ListQuery = z.object({
  app: z.enum(["driver", "rider", "admin"]).optional(),
  // The crash group's timeline (Crashes & errors row) and the "not crashes" tab (suspicious, switch, admin panel).
  errorId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  other: z.enum(["true", "false"]).optional(),
  reason: z.enum(["error", "suspicious", "switch"]).optional(),
  subjectId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const SettingsBody = z
  .object({
    enabled: z.boolean().optional(),
    apps: z.object({ driver: z.boolean().optional(), rider: z.boolean().optional(), admin: z.boolean().optional() }).strict().optional(),
    keepDays: z.number().int().min(1).max(30).optional(),
    everyMinutes: z.number().int().min(1).max(60).optional(),
    defaultHours: z.number().int().min(1).max(168).optional(),
  })
  .strict();
const SwitchBody = z.object({ hours: z.number().int().min(1).max(168).optional() }).strict();
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Row = {
  trace_id: string; app: string; actor: string; subject_id: string; reason: string; detail: string | null; platform: string | null;
  app_version: string | null; event_count: number; received_at: Date; error_id: string | null;
};
const summary = (r: Row) => ({
  traceId: r.trace_id,
  app: r.app,
  actor: r.actor,
  subjectId: r.subject_id,
  person: shortHash(`${r.actor}:${r.subject_id}`),
  reason: r.reason,
  ...(r.detail !== null ? { detail: r.detail } : {}),
  ...(r.platform !== null ? { platform: r.platform } : {}),
  ...(r.app_version !== null ? { appVersion: r.app_version } : {}),
  eventCount: r.event_count,
  ...(r.error_id !== null ? { errorId: r.error_id } : {}),
  receivedAt: new Date(r.received_at).toISOString(),
});

export type TraceDeps = { db: Db; jwtSecret: string; clock?: () => Date };

export async function traceRoutes(app: FastifyInstance, deps: TraceDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const perPerson = new Map<string, { start: number; n: number }>();
  const caller = async (request: FastifyRequest): Promise<Principal | null> => {
    if (request.headers.authorization === undefined) return null;
    try {
      return await authenticate(request, guard, ["rider", "driver", "admin"]);
    } catch (error) {
      // A stale token loses the trace quietly (202); the owner's addition: the admin panel sends its own (app admin).
      if (error instanceof ApiError && error.code === "forbidden") throw error;
      return null;
    }
  };

  app.post(`${API_PREFIX}/telemetry/traces`, { bodyLimit: 2 * TRACE.maxBodyBytes }, async (request, reply) => {
    const who = await caller(request);
    const size = Buffer.byteLength(JSON.stringify(request.body ?? {}));
    if (size > TRACE.maxBodyBytes) throw badRequest(`The body is larger than ${TRACE.maxBodyBytes} bytes.`, "payload_too_large");
    const body = parseBody(TraceBody, request.body);
    // Only a signed-in rider or driver is stored (the trace is about one person); else 202 and nothing kept.
    if (who === null || (who.actor !== "driver" && who.actor !== "rider" && who.actor !== "admin")) return reply.status(202).send();
    const actor = who.actor as "driver" | "rider" | "admin";
    const at = now();
    const settings = await readTraceSettings(deps.db);
    if (!traceOnFor(settings, actor)) return reply.status(202).send();
    const key = `${who.actor}:${who.subjectId}`;
    const w = perPerson.get(key);
    if (w === undefined || at.getTime() - w.start >= 3_600_000) {
      if (perPerson.size > 10_000) perPerson.clear();
      perPerson.set(key, { start: at.getTime(), n: 1 });
    } else if (++w.n > TRACES_PER_PERSON_PER_HOUR) return reply.status(202).send();
    const events = scrubTraceEvents(body.events);
    const detail = body.detail !== undefined && !badValue(body.detail) ? body.detail : null;
    // An error trace is linked to the crash group the same device reported in the last 2 minutes (the row's timeline).
    const group =
      body.reason === "error"
        ? await deps.db
            .selectFrom("error_group_devices")
            .select("error_id")
            .where("device", "=", deviceHash(key))
            .where("last_seen", ">=", new Date(at.getTime() - 120_000))
            .orderBy("last_seen", "desc")
            .limit(1)
            .executeTakeFirst()
        : undefined;
    await deps.db
      .insertInto("app_traces")
      .values({
        app: actor,
        actor,
        error_id: group?.error_id ?? null,
        subject_id: who.subjectId,
        reason: body.reason,
        detail,
        platform: body.platform ?? null,
        app_version: body.appVersion !== undefined && !badValue(body.appVersion.replace(/\+/g, "-")) ? body.appVersion : null,
        event_count: events.length,
        events: JSON.stringify(events),
        received_at: at,
      })
      .execute();
    // Owner 2026-11-29: ONE short structured line per received trace, read by a daily check from the Render logs. No PII.
    request.log.info(
      { msg: "trace_summary", app: actor, person: shortHash(key), trigger: body.reason, top: detail ?? topEvent(events), count: events.length },
      "trace_summary",
    );
    return reply.status(202).send();
  });

  app.get(`${API_PREFIX}/telemetry/trace-switch`, async (request) => {
    const who = await authenticate(request, guard, ["rider", "driver", "admin"]);
    const settings = await readTraceSettings(deps.db);
    const row = await deps.db
      .selectFrom("trace_switches")
      .select("until")
      .where("actor", "=", who.actor as "driver" | "rider" | "admin")
      .where("subject_id", "=", who.subjectId)
      .executeTakeFirst();
    const enabled = traceOnFor(settings, who.actor as TraceApp);
    const on = enabled && row !== undefined && new Date(row.until) > now();
    return { enabled, on, until: on ? new Date(row!.until).toISOString() : null, everyMinutes: settings.everyMinutes };
  });

  app.get(`${API_PREFIX}/admin/traces`, async (request) => {
    await authenticateAdmin(request, guard);
    const q = parseBody(ListQuery, request.query);
    let query = deps.db
      .selectFrom("app_traces")
      .select(["trace_id", "app", "actor", "subject_id", "reason", "detail", "platform", "app_version", "event_count", "received_at", "error_id"])
      .orderBy("received_at", "desc")
      .orderBy("trace_id", "desc")
      .limit(q.limit + 1);
    if (q.app) query = query.where("app", "=", q.app);
    if (q.reason) query = query.where("reason", "=", q.reason);
    if (q.subjectId) query = query.where("subject_id", "=", q.subjectId);
    if (q.errorId) query = query.where("error_id", "=", q.errorId);
    if (q.other === "true") query = query.where((eb) => eb.or([eb("reason", "!=", "error"), eb("app", "=", "admin")]));
    if (q.cursor) {
      const [time, id] = Buffer.from(q.cursor, "base64url").toString("utf8").split("|");
      if (time === undefined || id === undefined || Number.isNaN(Date.parse(time)) || !UUID.test(id)) throw badRequest("Not a valid cursor.", "invalid_cursor");
      query = query.where((eb) => eb.or([eb("received_at", "<", new Date(time)), eb.and([eb("received_at", "=", new Date(time)), eb("trace_id", "<", id)])]));
    }
    const rows = (await query.execute()) as Row[];
    const more = rows.length > q.limit;
    const items = rows.slice(0, q.limit).map(summary);
    const last = items[items.length - 1];
    return { items, nextCursor: more && last ? Buffer.from(`${last.receivedAt}|${last.traceId}`).toString("base64url") : null };
  });

  app.get(`${API_PREFIX}/admin/traces/settings`, async (request) => {
    await authenticateAdmin(request, guard);
    return readTraceSettings(deps.db);
  });

  app.put(`${API_PREFIX}/admin/traces/settings`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.publish");
    const body = parseBody(SettingsBody, request.body);
    return deps.db.transaction().execute(async (trx) => {
      const before = await readTraceSettings(trx);
      const next: TraceSettings = { ...before, ...body, apps: { ...before.apps, ...(body.apps ?? {}) } };
      await trx
        .insertInto("trace_settings")
        .values({ id: 1, enabled: next.enabled, driver_on: next.apps.driver, rider_on: next.apps.rider, admin_on: next.apps.admin, keep_days: next.keepDays, every_minutes: next.everyMinutes, default_hours: next.defaultHours, updated_at: now() })
        .onConflict((oc) => oc.column("id").doUpdateSet({ enabled: next.enabled, driver_on: next.apps.driver, rider_on: next.apps.rider, admin_on: next.apps.admin, keep_days: next.keepDays, every_minutes: next.everyMinutes, default_hours: next.defaultHours, updated_at: now() }))
        .execute();
      await audit(trx, { adminId: who.subjectId, action: "trace_settings.update", targetType: "trace_settings", targetId: "1", detail: { before, after: next }, at: now() });
      return next;
    });
  });

  app.get(`${API_PREFIX}/admin/traces/:traceId`, async (request) => {
    await authenticateAdmin(request, guard);
    const traceId = (request.params as { traceId: string }).traceId;
    if (!UUID.test(traceId)) throw badRequest("Not a valid id.", "invalid_id");
    const row = await deps.db.selectFrom("app_traces").selectAll().where("trace_id", "=", traceId).executeTakeFirst();
    if (row === undefined) throw notFound("No such trace.");
    const events = typeof row.events === "string" ? JSON.parse(row.events) : row.events;
    return { summary: summary(row as Row), events };
  });

  const person = (request: FastifyRequest) => {
    const { actor, subjectId } = request.params as { actor: string; subjectId: string };
    if ((actor !== "driver" && actor !== "rider" && actor !== "admin") || !ID.test(subjectId)) throw badRequest("Not a valid person.", "invalid_id");
    return { actor: actor as "driver" | "rider" | "admin", subjectId };
  };
  const switchOf = async (ex: Executor, actor: "driver" | "rider" | "admin", subjectId: string) => {
    const row = await ex.selectFrom("trace_switches").select("until").where("actor", "=", actor).where("subject_id", "=", subjectId).executeTakeFirst();
    const on = row !== undefined && new Date(row.until) > now();
    return { actor, subjectId, on, until: on ? new Date(row!.until).toISOString() : null };
  };

  app.get(`${API_PREFIX}/admin/traces/switches/:actor/:subjectId`, async (request) => {
    await authenticateAdmin(request, guard);
    const p = person(request);
    return switchOf(deps.db, p.actor, p.subjectId);
  });

  app.put(`${API_PREFIX}/admin/traces/switches/:actor/:subjectId`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.publish");
    const p = person(request);
    const body = parseBody(SwitchBody, request.body ?? {});
    return deps.db.transaction().execute(async (trx) => {
      const settings = await readTraceSettings(trx);
      const at = now();
      const until = new Date(at.getTime() + (body.hours ?? settings.defaultHours) * 3_600_000);
      await trx
        .insertInto("trace_switches")
        .values({ actor: p.actor, subject_id: p.subjectId, until, set_by: who.subjectId, set_at: at })
        .onConflict((oc) => oc.columns(["actor", "subject_id"]).doUpdateSet({ until, set_by: who.subjectId, set_at: at }))
        .execute();
      await audit(trx, { adminId: who.subjectId, action: "trace_switch.on", targetType: p.actor, targetId: p.subjectId, detail: { until: until.toISOString() }, at });
      return switchOf(trx, p.actor, p.subjectId);
    });
  });

  app.delete(`${API_PREFIX}/admin/traces/switches/:actor/:subjectId`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.publish");
    const p = person(request);
    return deps.db.transaction().execute(async (trx) => {
      await trx.deleteFrom("trace_switches").where("actor", "=", p.actor).where("subject_id", "=", p.subjectId).execute();
      await audit(trx, { adminId: who.subjectId, action: "trace_switch.off", targetType: p.actor, targetId: p.subjectId, at: now() });
      return switchOf(trx, p.actor, p.subjectId);
    });
  });
}

