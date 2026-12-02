import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { audit } from "../admin/audit.js";
import { authenticate, authenticateAdmin } from "../auth/guard.js";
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

export async function readSentrySettings(ex: Executor): Promise<SentrySettings> {
  const row = await ex.selectFrom("sentry_settings").selectAll().where("id", "=", 1).executeTakeFirst();
  return row === undefined ? { rider: true, driver: true, admin: true } : { rider: row.rider_on, driver: row.driver_on, admin: row.admin_on };
}

/** "Rider #1234": the role and the last 4 characters of the id (every admin). */
export const personLabel = (role: SentryApp, id: string) => `${role[0]!.toUpperCase()}${role.slice(1)} #${id.slice(-4)}`;

export type SentryDeps = { db: Db; jwtSecret: string; token?: string | undefined; org: string; fetch?: typeof fetch; clock?: () => Date };

const AppQuery = z.object({ app: z.enum(["rider", "driver", "admin"]).optional() });
const AppParam = z.object({ app: z.enum(["rider", "driver", "admin"]) });
const IssueParam = z.object({ app: z.enum(["rider", "driver", "admin"]), issueId: z.string().regex(/^[0-9]{1,20}$/) });
const ListQuery = z.object({ cursor: z.string().regex(/^[0-9:-]{1,200}$/).optional() });
const SettingsBody = z.object({ apps: z.object({ rider: z.boolean().optional(), driver: z.boolean().optional(), admin: z.boolean().optional() }).strict().optional() }).strict();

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
  ...(r.shortId ? { shortId: r.shortId } : {}),
  title: r.title ?? "",
  ...(r.culprit ? { culprit: r.culprit } : {}),
  ...(r.level ? { level: r.level } : {}),
  ...(r.status ? { status: r.status } : {}),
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
      out.push(`${f.function ?? "?"} (${f.filename ?? f.module ?? "?"}${f.lineNo !== undefined ? `:${f.lineNo}` : ""})`);
      if (out.length >= 20) return out;
    }
  }
  return out;
}
function crumbs(e: RawEvent): string[] {
  const b = e.entries?.find((x) => x.type === "breadcrumbs");
  return ((b?.data?.values ?? []) as { category?: string; message?: string }[]).slice(-30).map((c) => `${c.category ?? ""} ${c.message ?? ""}`.trim());
}
const tag = (e: RawEvent, k: string) => e.tags?.find((t) => t.key === k)?.value;

export async function sentryRoutes(app: FastifyInstance, deps: SentryDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const doFetch = deps.fetch ?? fetch;
  const configured = deps.token !== undefined && deps.token !== "";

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

  // Read by the apps before Sentry.init; no sign-in needed (a crash before sign-in is caught too).
  app.get(`${API_PREFIX}/telemetry/sentry-switch`, async (request) => {
    const q = parseBody(AppQuery, request.query);
    // ?app= (before sign-in); without it the signed-in caller's own app; neither = off (no app named).
    if (q.app === undefined && request.headers.authorization === undefined) return { on: false };
    const which = q.app ?? ((await authenticate(request, guard, ["rider", "driver", "admin"])).actor as SentryApp);
    const settings = await readSentrySettings(deps.db);
    return { on: settings[which] };
  });

  app.get(`${API_PREFIX}/admin/sentry/settings`, async (request) => {
    await authenticateAdmin(request, guard);
    return { configured, apps: await readSentrySettings(deps.db) };
  });

  app.put(`${API_PREFIX}/admin/sentry/settings`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.publish");
    const body = parseBody(SettingsBody, request.body ?? {});
    return deps.db.transaction().execute(async (trx) => {
      const before = await readSentrySettings(trx);
      const next: SentrySettings = { ...before, ...(body.apps ?? {}) };
      const values = { rider_on: next.rider, driver_on: next.driver, admin_on: next.admin, updated_at: now() };
      await trx.insertInto("sentry_settings").values({ id: 1, ...values }).onConflict((oc) => oc.column("id").doUpdateSet(values)).execute();
      await audit(trx, { adminId: who.subjectId, action: "sentry_settings.update", targetType: "sentry_settings", targetId: "1", detail: { before, after: next }, at: now() });
      return { configured, apps: next };
    });
  });

  app.get(`${API_PREFIX}/admin/sentry/:app/issues`, async (request) => {
    await authenticateAdmin(request, guard);
    const p = parseBody(AppParam, request.params);
    const q = parseBody(ListQuery, request.query);
    const qs = new URLSearchParams({ statsPeriod: "14d", sort: "date", limit: "50", ...(q.cursor ? { cursor: q.cursor } : {}) });
    const { body, link } = await sentry(`/projects/${deps.org}/${SENTRY_PROJECTS[p.app]}/issues/?${qs}`);
    return { items: (Array.isArray(body) ? (body as RawIssue[]) : []).map(issueOut), nextCursor: nextCursor(link) };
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
    const out = [];
    for (const e of events) {
      const id = e.user?.id;
      const role = tag(e, "role");
      let person: Record<string, string> | undefined;
      if (id && /^[A-Za-z0-9_-]{1,64}$/.test(id) && (role === "rider" || role === "driver" || role === "admin")) {
        persons.add(`${role}:${id}`);
        person = { role, subjectId: id, label: personLabel(role, id) };
        if (reveal) {
          const row =
            role === "rider"
              ? await deps.db.selectFrom("riders").select(["first_name", "phone"]).where("rider_id", "=", id).executeTakeFirst()
              : role === "driver"
                ? await deps.db.selectFrom("drivers").select(["first_name", "phone"]).where("driver_id", "=", id).executeTakeFirst()
                : await deps.db.selectFrom("admins").select(["first_name"]).where("admin_id", "=", id).executeTakeFirst().then((r) => (r ? { first_name: r.first_name, phone: null } : undefined));
          if (row?.first_name) person["firstName"] = row.first_name;
          if (row?.phone) person["phone"] = row.phone;
        }
      }
      const release = typeof e.release === "string" ? e.release : (e.release?.version ?? tag(e, "release"));
      const os = tag(e, "os") ?? ([e.contexts?.os?.name, e.contexts?.os?.version].filter(Boolean).join(" ") || undefined);
      const device = tag(e, "device") ?? e.contexts?.device?.model;
      out.push({
        eventId: String(e.eventID ?? e.id ?? ""),
        at: iso(e.dateCreated) ?? new Date(0).toISOString(),
        ...(e.title || e.message ? { message: e.title ?? e.message } : {}),
        ...(release ? { release } : {}),
        ...(e.platform ? { platform: e.platform } : {}),
        ...(os ? { os } : {}),
        ...(device ? { device } : {}),
        frames: frames(e),
        breadcrumbs: crumbs(e),
        ...(person ? { person } : {}),
      });
    }
    // Owner 2026-12-02: every view is logged (who, role, which people, whether name and phone were shown).
    await deps.db
      .insertInto("sentry_views")
      .values({ admin_id: who.subjectId, admin_role: who.role ?? "", app: p.app, issue_id: p.issueId, persons: JSON.stringify([...persons]), revealed: reveal && persons.size > 0, viewed_at: now() })
      .execute();
    return { issue: issueOut(issue), events: out };
  });
}
