import type { FastifyInstance } from "fastify";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { sql } from "kysely";
import { audit } from "../admin/audit.js";
import { adminCoversZone, authenticate, authenticateAdmin, type Principal } from "../auth/guard.js";
import { riderInZones, zonesOf } from "../admin/lists.js";
import { allowBreadcrumb, ALLOWED_MESSAGES, frameText, REMOVED, safeNameVersion, safeToken, safeType } from "./sentryAllow.js";

/** Allowlist on the relay (contract.json#sentry.allow): a title / message is "Type: [message removed]" unless it is a fixed safe text. */
const TITLE_HEADS = new Set(["App Hanging", "App hanging", "ANR", "Application Not Responding", "Fatal Exception", "WatchdogTermination", "Fatal error"]);
const LEVELS = new Set(["fatal", "error", "warning", "info", "debug", "sample"]);
const STATUSES = new Set(["unresolved", "resolved", "ignored", "reprocessing", "muted"]);
const PLATFORMS = new Set(["dart", "flutter", "cocoa", "java", "javascript", "native", "android", "node", "python", "objc", "swift", "other"]);
const EVENT_ID = /^[0-9a-f]{8,40}$/;
export function relayTitle(raw: string | undefined): string {
  const t = (raw ?? "").trim();
  if (ALLOWED_MESSAGES.includes(t)) return t;
  const i = t.indexOf(":");
  const head = i >= 0 ? t.slice(0, i) : t;
  const rest = i >= 0 ? t.slice(i + 1).trim() : "";
  // Native titles like "App Hanging: ..." / "ANR: ..." keep their kind; anything else needs an identifier type.
  if (TITLE_HEADS.has(head)) return `${head}: ${ALLOWED_MESSAGES.includes(rest) ? rest : REMOVED}`;
  if (safeType(head) !== head) return REMOVED;
  return i < 0 ? head : `${head}: ${ALLOWED_MESSAGES.includes(rest) ? rest : REMOVED}`;
}
import type { Db, Executor } from "../db/db.js";
import { ApiError, notFound } from "../http/errors.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";

/**
 * v0.18.196 (contract.json#sentry; owner 2026-12-02 "Yes, add Sentry" (EU), "Owner + support role"): Sentry next to the
 * crash catcher and the bug log. The apps ask GET /telemetry/sentry-switch whether to start Sentry; the admin reads the
 * Sentry issues of each app THROUGH the server (read-only calls to https://de.sentry.io/api/0 with SENTRY_API_TOKEN). The
 * Sentry user id (+ tag role) is mapped to our person: every admin sees "Rider #1234", only the roles super and support also
 * see the first name and phone, and every issue view is one row in sentry_views.
 */
export const SENTRY_API = "https://de.sentry.io/api/0";
export type SentryApp = "rider" | "driver" | "admin";
export const SENTRY_PROJECTS: Record<SentryApp, string> = { rider: "movera-rider", driver: "movera-driver", admin: "movera-admin" };
/** contract.json#sentry.roles.revealRoles: super = the owner. */
export const SENTRY_REVEAL_ROLES: ReadonlySet<string> = new Set(["super", "support"]);
export type SentrySettings = { rider: boolean; driver: boolean; admin: boolean };
/** Default off per app until the owner turns it on; the view log is kept 90 days. */
export const SENTRY_DEFAULTS = { apps: { rider: false, driver: false, admin: false }, keepDays: 90, netErrors: { rider: false, driver: false, admin: false } } as const;
/** GET /telemetry/sentry-switch calls per address and minute (contract.json#sentry.setting). */
export const SENTRY_SWITCH_PER_MINUTE = 30;

export async function readSentrySettings(ex: Executor): Promise<{ apps: SentrySettings; keepDays: number; netErrors: SentrySettings }> {
  const row = await ex.selectFrom("sentry_settings").selectAll().where("id", "=", 1).executeTakeFirst();
  return row === undefined
    ? { apps: { ...SENTRY_DEFAULTS.apps }, keepDays: SENTRY_DEFAULTS.keepDays, netErrors: { ...SENTRY_DEFAULTS.netErrors } }
    : { apps: { rider: row.rider_on, driver: row.driver_on, admin: row.admin_on }, keepDays: row.keep_days, netErrors: { rider: row.rider_net_errors, driver: row.driver_net_errors, admin: row.admin_net_errors } };
}

/** v0.18.201 (contract.json#sentryTest): a test request is valid 10 minutes; a newer one replaces it. */
export const SENTRY_TEST_TTL_MS = 10 * 60 * 1000;
export type SentryTest = { app: SentryApp; testId: string; requestedAt: string; expiresAt: string };
export async function readSentryTests(ex: Executor, now: Date): Promise<Partial<Record<SentryApp, SentryTest>>> {
  const row = await ex.selectFrom("sentry_settings").selectAll().where("id", "=", 1).executeTakeFirst();
  const out: Partial<Record<SentryApp, SentryTest>> = {};
  if (row === undefined) return out;
  for (const a of ["rider", "driver", "admin"] as const) {
    const id = row[`${a}_test_id`];
    const at = row[`${a}_test_at`];
    if (!id || !at) continue;
    const t = new Date(at).getTime();
    if (now.getTime() - t >= SENTRY_TEST_TTL_MS) continue;
    out[a] = { app: a, testId: id, requestedAt: new Date(t).toISOString(), expiresAt: new Date(t + SENTRY_TEST_TTL_MS).toISOString() };
  }
  return out;
}

/**
 * v0.18.203 (contract.json#sentryTest.testCap; Fable post-merge review of v0.18.201): one press must not become one event per
 * running app, and callers that cannot send must not use it up. A test id goes to the first SENTRY_TEST_CAP_PER_APP DISTINCT
 * callers per app, keyed like the switch rate limit (the address), stored only as a hash salted with the test id. The same
 * caller gets it again without a new slot. One atomic UPDATE (shared by every server copy), only while that test id is
 * still the stored one. True = include it.
 */
export const SENTRY_TEST_CAP_PER_APP = 10;
export async function takeSentryTestSlot(ex: Executor, app: SentryApp, testId: string, callerKey: string): Promise<boolean> {
  const col = `${app}_test_callers` as const;
  const key = createHash("sha256").update(`${testId}:${callerKey}`).digest("hex").slice(0, 32);
  const r = await sql<{ id: number }>`UPDATE sentry_settings SET ${sql.ref(col)} = CASE WHEN ${key} = ANY(${sql.ref(col)}) THEN ${sql.ref(col)} ELSE array_append(${sql.ref(col)}, ${key}::text) END
    WHERE id = 1 AND ${sql.ref(`${app}_test_id`)} = ${testId} AND (${key} = ANY(${sql.ref(col)}) OR cardinality(${sql.ref(col)}) < ${SENTRY_TEST_CAP_PER_APP})
    RETURNING id`.execute(ex);
  return r.rows.length > 0;
}

/** Housekeeping cleanup_sentry_views: view-log rows older than keep_days. */
export async function purgeOldSentryViews(ex: Executor, now: Date, limit: number): Promise<number> {
  const { keepDays } = await readSentrySettings(ex);
  const cut = new Date(now.getTime() - keepDays * 24 * 3600 * 1000);
  const old = ex.selectFrom("sentry_views").select("view_id").where("viewed_at", "<", cut).limit(limit);
  const gone = await ex.deleteFrom("sentry_views").where("viewed_at", "<", cut).where("view_id", "in", old).executeTakeFirst();
  return Number(gone.numDeletedRows);
}

/** "Rider #1234": the role and the last 4 characters of the id (every admin). */
export const personLabel = (role: SentryApp, id: string) => `${role[0]!.toUpperCase()}${role.slice(1)} #${id.slice(-4)}`;

export type SentryDeps = { db: Db; jwtSecret: string; token?: string | undefined; org?: string | undefined; fetch?: typeof fetch; clock?: () => Date };

const AppQuery = z.object({ app: z.enum(["rider", "driver", "admin"]).optional() });
const AppParam = z.object({ app: z.enum(["rider", "driver", "admin"]) });
const IssueParam = z.object({ app: z.enum(["rider", "driver", "admin"]), issueId: z.string().regex(/^[0-9]{1,20}$/) });
const ListQuery = z.object({ cursor: z.string().regex(/^[0-9:-]{1,200}$/).optional(), view: z.enum(["open"]).optional() });
const AppBools = z.object({ rider: z.boolean().optional(), driver: z.boolean().optional(), admin: z.boolean().optional() }).strict();
const SettingsBody = z.object({ apps: AppBools.optional(), keepDays: z.number().int().min(1).max(365).optional(), netErrors: AppBools.optional() }).strict();
const ViewsQuery = z.object({ cursor: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type RawIssue = { id: string; shortId?: string; title?: string; culprit?: string; level?: string; status?: string; count?: string | number; userCount?: number; firstSeen?: string; lastSeen?: string; project?: { slug?: string } };
type RawEvent = {
  eventID?: string; id?: string; dateCreated?: string; title?: string; message?: string; platform?: string; release?: string | { version?: string };
  user?: { id?: string } | null; tags?: { key: string; value: string }[];
  contexts?: { os?: { name?: string; version?: string }; device?: { model?: string } };
  entries?: { type: string; data?: { values?: unknown[] } }[];
};

const iso = (v: string | undefined) => (v && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : undefined);
const issueOut = (r: RawIssue) => ({
  issueId: String(r.id),
  ...(r.shortId && /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+){1,4}$/.test(r.shortId) ? { shortId: r.shortId } : {}),
  title: relayTitle(r.title),
  ...(frameText(r.culprit) && frameText(r.culprit) !== "[frame]" ? { culprit: frameText(r.culprit) } : {}),
  ...(r.level && LEVELS.has(r.level) ? { level: r.level } : {}),
  ...(r.status && STATUSES.has(r.status) ? { status: r.status } : {}),
  count: Number(r.count ?? 0),
  userCount: Number(r.userCount ?? 0),
  ...(iso(r.firstSeen) ? { firstSeen: iso(r.firstSeen) } : {}),
  lastSeen: iso(r.lastSeen) ?? new Date(0).toISOString(),
});

/** The next page cursor from Sentry's Link header (rel="next"; results="true"). */
export function nextCursor(link: string | null): string | null {
  if (!link) return null;
  for (const part of link.split(",")) {
    if (/rel="next"/.test(part) && /results="true"/.test(part)) return /cursor="([^"]+)"/.exec(part)?.[1] ?? null;
  }
  return null;
}

function frames(e: RawEvent): string[] {
  const ex = e.entries?.find((x) => x.type === "exception");
  const out: string[] = [];
  for (const v of (ex?.data?.values ?? []) as { stacktrace?: { frames?: { function?: string; filename?: string; module?: string; lineNo?: number }[] } }[]) {
    for (const f of [...(v.stacktrace?.frames ?? [])].reverse()) {
      // File names and line numbers are kept; a function or file that is not a plain identifier / path is [frame].
      out.push(`${frameText(f.function) ?? "?"} (${frameText(f.filename ?? f.module) ?? "?"}${Number.isInteger(f.lineNo) ? `:${f.lineNo}` : ""})`);
      if (out.length >= 20) return out;
    }
  }
  return out;
}
function crumbs(e: RawEvent): string[] {
  const b = e.entries?.find((x) => x.type === "breadcrumbs");
  // Category, level and the allowed route / HTTP templates only; never the message or other data.
  return ((b?.data?.values ?? []) as unknown[]).slice(-30).map((raw) => {
    const c = allowBreadcrumb(raw) ?? {};
    const d = (c["data"] ?? {}) as Record<string, unknown>;
    return [c["category"] ?? c["type"] ?? "", d["from"] !== undefined || d["to"] !== undefined ? `${d["from"] ?? ""} -> ${d["to"] ?? ""}` : "", d["method"] ?? "", d["status_code"] ?? "", d["url"] ?? ""]
      .map(String).filter(Boolean).join(" ");
  });
}
const tag = (e: RawEvent, k: string) => e.tags?.find((t) => t.key === k)?.value;

export async function sentryRoutes(app: FastifyInstance, deps: SentryDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const doFetch = deps.fetch ?? fetch;
  const configured = !!deps.token && !!deps.org;
  const perAddress = new Map<string, { start: number; n: number }>();

  const sentry = async (path: string): Promise<{ body: unknown; link: string | null }> => {
    if (!configured) throw new ApiError("unavailable", "Sentry is not configured.", { reason: "sentry_not_configured" });
    let res: Response;
    try {
      res = await doFetch(`${SENTRY_API}${path}`, { headers: { authorization: `Bearer ${deps.token}` }, signal: AbortSignal.timeout(8000) });
    } catch {
      throw new ApiError("unavailable", "Sentry did not answer.", { reason: "sentry_unavailable" });
    }
    if (res.status === 404) throw notFound("No such Sentry issue.", "sentry_issue_not_found");
    if (!res.ok) throw new ApiError("unavailable", "Sentry did not answer.", { reason: "sentry_unavailable" });
    return { body: await res.json(), link: res.headers.get("link") };
  };

  const logView = (who: Principal, a: SentryApp, issueId: string, persons: string[], revealed: boolean) =>
    deps.db
      .insertInto("sentry_views")
      .values({ admin_id: who.subjectId, admin_role: who.role ?? "", app: a, issue_id: issueId, persons: JSON.stringify(persons), revealed, viewed_at: now() })
      .execute();

  /** First name + phone of one person, only inside the admin's zones (support limited to zones); an admin person: super only. */
  const personRow = async (who: Principal, role: SentryApp, id: string): Promise<{ first_name: string | null; phone: string | null } | undefined> => {
    const zones = zonesOf(who);
    if (role === "rider") {
      let q = deps.db.selectFrom("riders").select(["first_name", "phone"]).where("rider_id", "=", id);
      if (zones) q = q.where(riderInZones(zones));
      return q.executeTakeFirst();
    }
    if (role === "driver") {
      const row = await deps.db.selectFrom("drivers").select(["first_name", "phone", "zone_ids"]).where("driver_id", "=", id).executeTakeFirst();
      if (!row || (zones && !row.zone_ids.some((z) => adminCoversZone(who, z)))) return undefined;
      return { first_name: row.first_name, phone: row.phone };
    }
    if (who.role !== "super") return undefined;
    const row = await deps.db.selectFrom("admins").select(["first_name"]).where("admin_id", "=", id).executeTakeFirst();
    return row ? { first_name: row.first_name, phone: null } : undefined;
  };

  // Owner 2026-12-02 "every view is logged": the log, newest first (audit.read).
  app.get(`${API_PREFIX}/admin/sentry/views`, async (request) => {
    await authenticateAdmin(request, guard, "audit.read");
    const q = parseBody(ViewsQuery, request.query);
    let query = deps.db.selectFrom("sentry_views").selectAll().orderBy("viewed_at", "desc").orderBy("view_id", "desc").limit(q.limit + 1);
    if (q.cursor) {
      const [time, id] = Buffer.from(q.cursor, "base64url").toString("utf8").split("|");
      if (time === undefined || id === undefined || Number.isNaN(Date.parse(time)) || !UUID.test(id)) throw new ApiError("invalid_request", "Not a valid cursor.", { reason: "invalid_cursor" });
      query = query.where((eb) => eb.or([eb("viewed_at", "<", new Date(time)), eb.and([eb("viewed_at", "=", new Date(time)), eb("view_id", "<", id)])]));
    }
    const rows = await query.execute();
    const items = rows.slice(0, q.limit).map((r) => ({
      viewId: r.view_id, adminId: r.admin_id, adminRole: r.admin_role, app: r.app, issueId: r.issue_id,
      persons: (typeof r.persons === "string" ? JSON.parse(r.persons) : r.persons) as string[], revealed: r.revealed, viewedAt: new Date(r.viewed_at).toISOString(),
    }));
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > q.limit && last ? Buffer.from(`${last.viewedAt}|${last.viewId}`).toString("base64url") : null };
  });

  // Read by the apps before Sentry.init; no sign-in needed (a crash before sign-in is caught too).
  app.get(`${API_PREFIX}/telemetry/sentry-switch`, async (request) => {
    const at = now().getTime();
    const w = perAddress.get(request.ip);
    if (w === undefined || at - w.start >= 60_000) {
      if (perAddress.size > 10_000) perAddress.clear();
      perAddress.set(request.ip, { start: at, n: 1 });
    } else if (++w.n > SENTRY_SWITCH_PER_MINUTE) throw new ApiError("rate_limited", "Too many requests.", { retryAfterSeconds: 60 });
    const q = parseBody(AppQuery, request.query);
    // ?app= (before sign-in); without it the signed-in caller's own app; neither = off (no app named).
    if (q.app === undefined && request.headers.authorization === undefined) return { on: false };
    const which = q.app ?? ((await authenticate(request, guard, ["rider", "driver", "admin"])).actor as SentryApp);
    const { apps, netErrors } = await readSentrySettings(deps.db);
    if (!apps[which]) return { on: false };
    // v0.18.201 (contract.json#sentryTest): netErrors only while on; the newest unexpired test request for this app.
    const test = (await readSentryTests(deps.db, now()))[which];
    // v0.18.203 (contract.json#sentryTest.testCap): the first 10 distinct callers (rate-limit key) per app get the test id.
    const give = test !== undefined && (await takeSentryTestSlot(deps.db, which, test.testId, request.ip));
    return { on: true, netErrors: netErrors[which], ...(give ? { testId: test.testId } : {}) };
  });

  app.get(`${API_PREFIX}/admin/sentry/settings`, async (request) => {
    await authenticateAdmin(request, guard);
    return { configured, ...(await readSentrySettings(deps.db)), tests: await readSentryTests(deps.db, now()) };
  });

  app.put(`${API_PREFIX}/admin/sentry/settings`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.publish");
    const body = parseBody(SettingsBody, request.body ?? {});
    return deps.db.transaction().execute(async (trx) => {
      const before = await readSentrySettings(trx);
      // v0.18.203 (owner 2026-12-05; contract.json#sentryTest.netErrors.permission): changing "Send network errors" is super
      // only (it can use a lot of the Sentry quota); nothing in that request is saved. An unchanged value is accepted, so a full save by config still works;
      // the app switches and keepDays keep settings.publish.
      const netChanges = Object.entries(body.netErrors ?? {}).some(([a, v]) => v !== undefined && v !== before.netErrors[a as SentryApp]);
      if (netChanges && who.role !== "super") throw new ApiError("forbidden", "Only the owner can change Send network errors.", { reason: "super_only" });
      const next = { apps: { ...before.apps, ...(body.apps ?? {}) }, keepDays: body.keepDays ?? before.keepDays, netErrors: { ...before.netErrors, ...(body.netErrors ?? {}) } };
      const values = {
        rider_on: next.apps.rider, driver_on: next.apps.driver, admin_on: next.apps.admin, keep_days: next.keepDays,
        rider_net_errors: next.netErrors.rider, driver_net_errors: next.netErrors.driver, admin_net_errors: next.netErrors.admin, updated_at: now(),
      };
      await trx.insertInto("sentry_settings").values({ id: 1, ...values }).onConflict((oc) => oc.column("id").doUpdateSet(values)).execute();
      await audit(trx, { adminId: who.subjectId, action: "sentry_settings.update", targetType: "sentry_settings", targetId: "1", detail: { before, after: next }, at: now() });
      return { configured, ...next, tests: await readSentryTests(trx, now()) };
    });
  });

  // v0.18.201 (contract.json#sentryTest; owner 2026-12-04): a one-shot test request; the app sends ONE "Movera Sentry test"
  // event when its switch check sees the new testId. Role super only; the app's switch must be on; audited.
  app.post(`${API_PREFIX}/admin/sentry/:app/test`, async (request, reply) => {
    const who = await authenticateAdmin(request, guard);
    if (who.role !== "super") throw new ApiError("forbidden", "Only the owner can send a Sentry test event.", { reason: "super_only" });
    const p = parseBody(AppParam, request.params);
    const at = now();
    const testId = randomBytes(8).toString("hex");
    const out = await deps.db.transaction().execute(async (trx) => {
      const { apps } = await readSentrySettings(trx);
      if (!apps[p.app]) throw new ApiError("conflict", "Turn Sentry on for the app first.", { reason: "sentry_switch_off" });
      const values = p.app === "rider" ? { rider_test_id: testId, rider_test_at: at, rider_test_callers: [] } : p.app === "driver" ? { driver_test_id: testId, driver_test_at: at, driver_test_callers: [] } : { admin_test_id: testId, admin_test_at: at, admin_test_callers: [] };
      await trx.updateTable("sentry_settings").set(values).where("id", "=", 1).execute();
      await audit(trx, { adminId: who.subjectId, action: "sentry_test.request", targetType: "sentry_settings", targetId: p.app, detail: { app: p.app, testId }, at });
      return { app: p.app, testId, requestedAt: at.toISOString(), expiresAt: new Date(at.getTime() + SENTRY_TEST_TTL_MS).toISOString() };
    });
    return reply.code(202).send(out);
  });

  app.get(`${API_PREFIX}/admin/sentry/:app/issues`, async (request) => {
    const who = await authenticateAdmin(request, guard);
    const p = parseBody(AppParam, request.params);
    const q = parseBody(ListQuery, request.query);
    const qs = new URLSearchParams({ statsPeriod: "14d", sort: "date", limit: "50", ...(q.cursor ? { cursor: q.cursor } : {}) });
    const { body, link } = await sentry(`/projects/${deps.org}/${SENTRY_PROJECTS[p.app]}/issues/?${qs}`);
    // An admin opening the list is logged (view=open); the panel's automatic refresh is not.
    if (q.view === "open") await logView(who, p.app, "list", [], false);
    return { items: (Array.isArray(body) ? (body as RawIssue[]) : []).filter((r) => /^\d{1,20}$/.test(String(r.id))).map(issueOut), nextCursor: nextCursor(link) };
  });

  app.get(`${API_PREFIX}/admin/sentry/:app/issues/:issueId`, async (request) => {
    const who = await authenticateAdmin(request, guard);
    const p = parseBody(IssueParam, request.params);
    const issue = (await sentry(`/organizations/${deps.org}/issues/${p.issueId}/`)).body as RawIssue;
    if (issue.project?.slug !== SENTRY_PROJECTS[p.app]) throw notFound("No such Sentry issue.", "sentry_issue_not_found");
    const raw = (await sentry(`/organizations/${deps.org}/issues/${p.issueId}/events/?full=true&limit=10`)).body;
    const events = (Array.isArray(raw) ? (raw as RawEvent[]) : []).slice(0, 10);
    const reveal = SENTRY_REVEAL_ROLES.has(who.role ?? "");
    const persons = new Set<string>();
    let revealedAny = false;
    const out = [];
    for (const e of events) {
      const id = e.user?.id;
      const role = tag(e, "role");
      let person: Record<string, string> | undefined;
      if (id && /^[A-Za-z0-9_-]{1,64}$/.test(id) && (role === "rider" || role === "driver" || role === "admin")) {
        persons.add(`${role}:${id}`);
        person = { role, subjectId: id, label: personLabel(role, id) };
        if (reveal) {
          const row = await personRow(who, role, id);
          if (row?.first_name) person["firstName"] = row.first_name;
          if (row?.phone) person["phone"] = row.phone;
          if (row?.first_name || row?.phone) revealedAny = true;
        }
      }
      const release = typeof e.release === "string" ? e.release : (e.release?.version ?? tag(e, "release"));
      const os = tag(e, "os") ?? ([e.contexts?.os?.name, e.contexts?.os?.version].filter(Boolean).join(" ") || undefined);
      const device = tag(e, "device") ?? e.contexts?.device?.model;
      out.push({
        eventId: EVENT_ID.test(String(e.eventID ?? e.id ?? "")) ? String(e.eventID ?? e.id) : "",
        at: iso(e.dateCreated) ?? new Date(0).toISOString(),
          ...(e.title || e.message ? { message: relayTitle(e.title ?? e.message) } : {}),
        ...(safeToken(release) ? { release: safeToken(release)! } : {}),
        ...(e.platform && PLATFORMS.has(e.platform) ? { platform: e.platform } : {}),
        ...(safeNameVersion(os) ? { os: safeNameVersion(os)! } : {}),
        ...(safeNameVersion(device) ? { device: safeNameVersion(device)! } : {}),
        frames: frames(e),
        breadcrumbs: crumbs(e),
        ...(person ? { person } : {}),
      });
    }
    // Owner 2026-12-02: every view is logged (who, role, which people, whether name and phone were shown).
    await logView(who, p.app, p.issueId, [...persons], revealedAny);
    return { issue: issueOut(issue), events: out };
  });
}
