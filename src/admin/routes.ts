import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { adminCoversZone, authenticate, authenticateAdmin } from "../auth/guard.js";
import { ApiError } from "../http/errors.js";
import { signOut } from "../auth/service.js";
import { API_PREFIX } from "../http/prefix.js";
import { readIdempotencyKey, runIdempotent, settleKey } from "../http/idempotency.js";
import { IDEMPOTENCY_KEY_TTL_MS } from "../jobs/housekeeping.js";
import { audit } from "./audit.js";
import { parseBody } from "../http/validate.js";
import { adminRefresh, adminSignIn, checkSetupLink, createSetupLink, loadAdminMe, setupPassword, type AdminDeps } from "./auth.js";

/** contract v0.5.1 §9: /admin/auth/* and /admin/agents/{adminId}/setup-link. */

// v0.18.226 (adminTwoFactor.signIn): the code of the authenticator app, or one recovery code (not both).
const SignInBody = z
  .object({ email: z.string().min(3).max(254), password: z.string().min(1).max(256), totpCode: z.string().regex(/^[0-9]{6}$/).optional(), recoveryCode: z.string().min(10).max(20).optional() })
  .refine((b) => b.totpCode === undefined || b.recoveryCode === undefined, "totpCode or recoveryCode, not both");
const SetupBody = z.object({ setupToken: z.string().min(16).max(256), password: z.string().min(1).max(256) });
const SetupCheckBody = z.object({ setupToken: z.string().min(16).max(256) });
const RefreshBody = z.object({ refreshToken: z.string().min(1).max(512) });
// contract v0.16.1 §9: the admin's own panel language; null clears it.
const FirstName = z.string().trim().min(1).max(40).refine((v) => !v.includes("@"), "A first name, not an e-mail.");
const MeBody = z.object({ language: z.enum(["en", "fr", "sv"]).nullable().optional(), firstName: FirstName.nullable().optional() }).strict().refine((b) => b.language !== undefined || b.firstName !== undefined, "language or firstName");
// v0.18.371 (contract.json#settleRequestKey): a sentAt that is missing or no time is answered too_old, never refused.
const SettleKeyBody = z.object({ key: z.string(), sentAt: z.unknown().optional() });
const SETTLE_KEY_ROUTE = `${API_PREFIX}/admin/request-keys/settle`;
/** A key may have been swept after IDEMPOTENCY_KEY_TTL_MS; an hour before that, "not there" no longer means "never ran". The same hour covers an admin's clock that runs ahead. */
const SETTLE_KEY_MARGIN_MS = 60 * 60 * 1000;
function keyStillKept(sentAt: unknown, now: Date): boolean {
  const read = z.string().datetime({ offset: true }).safeParse(sentAt);
  if (!read.success) return false;
  const age = now.getTime() - new Date(read.data).getTime();
  return age >= -SETTLE_KEY_MARGIN_MS && age <= IDEMPOTENCY_KEY_TTL_MS - SETTLE_KEY_MARGIN_MS;
}
const AdminIdParam = z.object({ adminId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });

export async function adminAuthRoutes(app: FastifyInstance, deps: AdminDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const client = (request: { ip: string; headers: Record<string, unknown> }) => ({
    ip: request.ip,
    userAgent: typeof request.headers["user-agent"] === "string" ? (request.headers["user-agent"] as string) : undefined,
  });

  app.post(`${API_PREFIX}/admin/auth/sign-in`, async (request) => adminSignIn(deps, parseBody(SignInBody, request.body), client(request)));

  app.post(`${API_PREFIX}/admin/auth/setup-password/check`, async (request) => checkSetupLink(deps, parseBody(SetupCheckBody, request.body).setupToken));

  app.post(`${API_PREFIX}/admin/auth/setup-password`, async (request) => setupPassword(deps, parseBody(SetupBody, request.body), client(request)));

  app.post(`${API_PREFIX}/admin/auth/refresh`, async (request) => adminRefresh(deps, parseBody(RefreshBody, request.body).refreshToken));

  app.post(`${API_PREFIX}/admin/auth/sign-out`, async (request, reply) => {
    const who = await authenticate(request, guard, ["admin"], { allowEndedSession: true });
    await signOut(deps.db, who.sessionId, deps.clock?.() ?? new Date());
    return reply.status(204).send();
  });

  app.get(`${API_PREFIX}/admin/auth/me`, async (request) => {
    const who = await authenticateAdmin(request, guard);
    return loadAdminMe(deps.db, who.subjectId);
  });

  // contract v0.16.1 §9 (owner 2026-10-29, "Fix fully (Recommended)"): any signed-in admin saves their own
  // panel language, so it stays after reload, sign-in and on other devices. Audited; no permission id.
  app.patch(`${API_PREFIX}/admin/auth/me`, async (request) => {
    const who = await authenticateAdmin(request, guard);
    const { language, firstName } = parseBody(MeBody, request.body);
    const key = request.headers["idempotency-key"];
    const now = deps.clock?.() ?? new Date();
    const result = await runIdempotent(
      deps.db,
      { actor: "admin", subjectId: who.subjectId, key: Array.isArray(key) ? key[0] : key, method: request.method, route: request.url.split("?")[0]!, body: request.body ?? null },
      async (trx) => {
        const before = await trx.selectFrom("admins").select(["language", "first_name"]).where("admin_id", "=", who.subjectId).forUpdate().executeTakeFirstOrThrow();
        // v0.18.18 (owner "Real name from Team"): the own first name.
        if (firstName !== undefined && before.first_name !== firstName) {
          await trx.updateTable("admins").set({ first_name: firstName, updated_at: now }).where("admin_id", "=", who.subjectId).execute();
          await audit(trx, { adminId: who.subjectId, action: "admin.first_name", targetType: "admin", targetId: who.subjectId, detail: { from: before.first_name, to: firstName }, at: now });
        }
        if (language !== undefined && before.language !== language) {
          await trx.updateTable("admins").set({ language, updated_at: now }).where("admin_id", "=", who.subjectId).execute();
          await audit(trx, { adminId: who.subjectId, action: "admin.language", targetType: "admin", targetId: who.subjectId, detail: { from: before.language, to: language }, at: now });
        }
        return { status: 200, body: await loadAdminMe(trx, who.subjectId) };
      },
    );
    return result.body;
  });

  // v0.18.371 (contract.json#settleRequestKey): what became of an earlier request of this admin, by its Idempotency-Key.
  // Only the admin's own keys; no key of its own (asking again is safe); the audit line never holds the stored answer.
  app.post(SETTLE_KEY_ROUTE, async (request) => {
    const who = await authenticateAdmin(request, guard);
    const body = parseBody(SettleKeyBody, request.body);
    const key = readIdempotencyKey(body.key);
    const now = deps.clock?.() ?? new Date();
    return deps.db.transaction().execute(async (trx) => {
      const { settled, first } = await settleKey(trx, { actor: "admin", subjectId: who.subjectId, key, method: "POST", route: SETTLE_KEY_ROUTE, mayTake: keyStillKept(body.sentAt, now) });
      if (settled.outcome !== "too_old") await audit(trx, { adminId: who.subjectId, action: "admin.request_key.settled", targetType: "request_key", targetId: key, detail: { outcome: settled.outcome, ...first }, at: now });
      return settled;
    });
  });

  // v0.18.18 (contract.json#adminNames, owner "Real name from Team"): admins as Team shows them, never the e-mail.
  const agentView = (r: { admin_id: string; first_name: string | null; role: string; zone_ids: string[] | null }) => ({ adminId: r.admin_id, ...(r.first_name ? { firstName: r.first_name } : {}), role: r.role, zones: r.zone_ids ?? ["*"] });
  const sharesZone = (who: { zones: string[] }, zones: string[] | null) => who.zones.includes("*") || (zones ?? ["*"]).some((z) => z !== "*" && who.zones.includes(z));
  // Checker MED1: a Super admin (role super, every zone) renames anyone; a Super admin limited to some zones renames
  // admins who share one of them; others with team.edit only non-Super admins who share one of their zones.
  const mayRename = (who: { role?: string; zones: string[] }, target: { role: string; zone_ids: string[] | null }) =>
    who.role === "super" ? who.zones.includes("*") || sharesZone(who, target.zone_ids) : target.role !== "super" && sharesZone(who, target.zone_ids);
  app.get(`${API_PREFIX}/admin/agents`, async (request) => {
    const who = await authenticateAdmin(request, guard, "team.read");
    const rows = await deps.db.selectFrom("admins").select(["admin_id", "first_name", "role", "zone_ids"]).where("active", "=", true).execute();
    // Checker MED1: role super sees every admin; others the admins who share one of their zones. Sorted by first name.
    const seen = who.role === "super" ? rows : rows.filter((r) => r.admin_id === who.subjectId || sharesZone(who, r.zone_ids));
    const key = (r: { first_name: string | null; admin_id: string }) => `${r.first_name === null ? "1" : "0"}${(r.first_name ?? "").toLocaleLowerCase("sv")}\u0000${r.admin_id}`;
    return { items: seen.sort((a, b) => key(a).localeCompare(key(b), "sv")).map(agentView) };
  });
  app.patch(`${API_PREFIX}/admin/agents/:adminId`, async (request) => {
    const who = await authenticateAdmin(request, guard, "team.edit");
    const { adminId } = parseBody(z.object({ adminId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }), request.params);
    // The scope is checked before the body, so another zone's admin gets 403, not a body error.
    const peek = await deps.db.selectFrom("admins").select(["role", "zone_ids"]).where("admin_id", "=", adminId).executeTakeFirst();
    // Checker MED1: role super renames anyone; others only non-Super admins who share one of their zones.
    if (peek && !mayRename(who, peek)) {
      throw new ApiError("forbidden", "This admin is outside your scope.", { reason: "zone_out_of_scope" });
    }
    const { firstName } = parseBody(z.object({ firstName: FirstName.nullable() }).strict(), request.body);
    const key = request.headers["idempotency-key"];
    const now = deps.clock?.() ?? new Date();
    const result = await runIdempotent(
      deps.db,
      { actor: "admin", subjectId: who.subjectId, key: Array.isArray(key) ? key[0] : key, method: request.method, route: request.url.split("?")[0]!, body: request.body ?? null },
      async (trx) => {
        const target = await trx.selectFrom("admins").select(["admin_id", "first_name", "role", "zone_ids"]).where("admin_id", "=", adminId).forUpdate().executeTakeFirst();
        if (!target) throw new ApiError("not_found", "No such admin.", { reason: "admin_not_found" });
        // A Super admin edits anyone; another admin only non-Super admins who share one of his zones.
        const allowed = mayRename(who, target);
        if (!allowed) throw new ApiError("forbidden", "This admin is outside your scope.", { reason: "zone_out_of_scope" });
        if (target.first_name !== firstName) {
          await trx.updateTable("admins").set({ first_name: firstName, updated_at: now }).where("admin_id", "=", adminId).execute();
          await audit(trx, { adminId: who.subjectId, action: "admin.first_name", targetType: "admin", targetId: adminId, detail: { from: target.first_name, to: firstName }, at: now });
        }
        return { status: 200, body: agentView({ ...target, first_name: firstName }) };
      },
    );
    return result.body;
  });

  app.post(`${API_PREFIX}/admin/agents/:adminId/setup-link`, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "team.edit");
    const { adminId } = parseBody(AdminIdParam, request.params);
    // The key is required like on every change, but the answer is not stored for replay: it holds a live
    // password link, and only its hash may be kept. A repeat makes a new link, which replaces the first.
    const key = request.headers["idempotency-key"];
    readIdempotencyKey(Array.isArray(key) ? key[0] : key);
    // A link lets its holder set the password, so only an admin whose zones cover the target's may make one
    // (audit Phase 4, P4-1: a Super admin limited to one zone could take over an all-zones Super admin).
    const target = await deps.db.selectFrom("admins").select("zone_ids").where("admin_id", "=", adminId).executeTakeFirst();
    if (target !== undefined && !who.zones.includes("*") && (target.zone_ids === null || !target.zone_ids.every((z) => adminCoversZone(who, z)))) {
      throw new ApiError("forbidden", "This admin's zones are outside your scope.", { reason: "zone_out_of_scope" });
    }
    return reply.status(201).send(await createSetupLink(deps, adminId, who.subjectId, { audit: true }));
  });
}
