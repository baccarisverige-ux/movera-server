import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { adminCoversZone, authenticateAdmin, type Principal } from "../auth/guard.js";
import type { ClientInfo } from "../auth/service.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { runIdempotent } from "../http/idempotency.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { ADMIN, openAdminSession, releaseSignInTry, reserveSignInTry, type AdminDeps } from "./auth.js";
import { requireFreshSecondFactor, withSecondFactorFailures } from "./secondFactor.js";
import { anyCardOnLive } from "../payments/cardZone.js"; // v0.18.226 P1 step 8
import { contract } from "../contract/contract.js";
const TWO_FACTOR_NEEDED_FOR_CARD = (contract as unknown as { cardPayments: { cardNeedsTwoFactor: { errorTexts: Record<string, { en: string }> } } }).cardPayments.cardNeedsTwoFactor.errorTexts["two_factor_needed_for_card"]!.en;
import { verify as argonVerify } from "@node-rs/argon2";
import { confirmEnrol, endAdminSessionsFor, enrolledAt, readEnrolToken, recoveryCodesLeft, removeTotp, startEnrol, totpEvent, totpKeyConfigured, totpRequired, unavailable } from "./totp.js";

/**
 * v0.18.226 (contract.json#adminTwoFactor): the enrol, the admin's own state, the switch "required" and a super admin's
 * reset of another admin. The enrol routes take EITHER the 10-minute enrol token of a forced enrol (no session yet) or a
 * normal admin session (an admin who sets it up himself). Every other admin route refuses the enrol token (it is not a
 * session; guard.ts).
 */
const Code = z.string().regex(/^[0-9]{6}$/);
const Reason = z.string().trim().min(3).max(300);
const ConfirmBody = z.object({ code: Code });
// Fable F5: turning it OFF also works with a recovery code (they need no key), so a lost key never keeps it ON.
const SwitchBody = z
  .object({ required: z.boolean(), totpCode: Code.optional(), recoveryCode: z.string().min(10).max(20).optional(), reason: z.string().optional() })
  .refine((b) => (b.totpCode === undefined) !== (b.recoveryCode === undefined), "totpCode or recoveryCode")
  .refine((b) => !b.required || b.totpCode !== undefined, "turning it on needs totpCode");
const EnrolBody = z.object({ password: z.string().min(1).max(256).optional() });
const ResetBody = z.object({ totpCode: Code, reason: z.string().optional() });
const AdminIdParam = z.object({ adminId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });

const isSuper = (who: Principal) => who.role === "super";
const needReason = (raw: unknown): string => {
  const r = Reason.safeParse(raw);
  if (!r.success) throw badRequest("Write a reason (3 to 300 characters).", "reason_required");
  return r.data;
};

export async function adminTotpRoutes(app: FastifyInstance, deps: AdminDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const client = (request: FastifyRequest): ClientInfo => ({ ip: request.ip, userAgent: typeof request.headers["user-agent"] === "string" ? request.headers["user-agent"] : undefined });
  const keyOf = (request: FastifyRequest) => {
    const value = request.headers["idempotency-key"];
    return Array.isArray(value) ? value[0] : value;
  };
  const idem = (request: FastifyRequest, subjectId: string) => ({ actor: "admin" as const, subjectId, key: keyOf(request), method: request.method, route: request.url.split("?")[0]!, body: request.body ?? null });

  /** The enrol caller: a forced-enrol token (byToken) or a signed-in admin. */
  async function enroller(request: FastifyRequest): Promise<{ adminId: string; email: string; byToken: boolean; sessionId: string | null; passwordHash: string | null }> {
    const header = request.headers.authorization;
    const raw = typeof header === "string" ? /^Bearer (te1\.[A-Za-z0-9_\-.]+)$/.exec(header.trim())?.[1] : undefined;
    const tokenAdmin = raw ? readEnrolToken(deps.jwtSecret, raw, now()) : null;
    if (raw && !tokenAdmin) throw new ApiError("unauthenticated", "The set-up link ended. Sign in again.", { reason: "totp_enrol_expired" });
    const session = tokenAdmin ? null : await authenticateAdmin(request, guard);
    const adminId = tokenAdmin ?? session!.subjectId;
    const row = await deps.db.selectFrom("admins").select(["email", "active", "password_hash"]).where("admin_id", "=", adminId).executeTakeFirst();
    if (!row || !row.active) throw new ApiError("unauthenticated", "Sign in again.", { reason: "invalid_credentials" });
    return { adminId, email: row.email, byToken: tokenAdmin !== null, sessionId: session?.sessionId ?? null, passwordHash: row.password_hash };
  }
  /**
   * Fable F3: setting up through a SESSION needs the password too (a stolen session cannot bind another authenticator).
   * A wrong one counts like a wrong sign-in password and obeys the same lock. The enrol-token path just checked it.
   */
  async function passwordCheck(who: { email: string; passwordHash: string | null }, password: string | undefined, ip: string | undefined, at: Date): Promise<void> {
    if (password === undefined) throw badRequest("Enter your password.", "password_required");
    // R8 (route 19): counted before the slow check, one at a time per e-mail and address, like the sign-in.
    const tryId = await reserveSignInTry(deps.db, who.email, ip, new Date(at.getTime() - ADMIN.failureWindowMs), at);
    const ok = who.passwordHash !== null && (await argonVerify(who.passwordHash, password).catch(() => false));
    if (!ok) throw new ApiError("unauthenticated", "Wrong password.", { reason: "invalid_credentials" });
    await releaseSignInTry(deps.db, tryId);
  }
  /** Wrong confirm codes count like wrong passwords (the same 5-per-15-minutes lock on the e-mail). */
  async function notLocked(email: string, at: Date): Promise<void> {
    const failures = await deps.db.selectFrom("admin_sign_in_failures").select((eb) => eb.fn.countAll<string>().as("n")).where("email", "=", email).where("at", ">", new Date(at.getTime() - ADMIN.failureWindowMs)).executeTakeFirstOrThrow();
    if (Number(failures.n) >= ADMIN.failuresPerEmail) throw new ApiError("rate_limited", "Too many wrong codes. Try again later.", { reason: "sign_in_locked", retryAfterSeconds: Math.ceil(ADMIN.failureWindowMs / 1000) });
  }

  app.post(`${API_PREFIX}/admin/auth/totp/enrol`, async (request) => {
    const who = await enroller(request);
    if (!who.byToken) await passwordCheck(who, parseBody(EnrolBody, request.body ?? {}).password, request.ip, now());
    return startEnrol(deps.db, { adminId: who.adminId, email: who.email }, now());
  });

  app.post(`${API_PREFIX}/admin/auth/totp/enrol/confirm`, async (request) => {
    const who = await enroller(request);
    const { code } = parseBody(ConfirmBody, request.body ?? {});
    const at = now();
    await notLocked(who.email, at);
    let after: (() => Promise<void>) | null = null;
    const answer = await deps.db
      .transaction()
      .execute(async (trx) => {
        const recoveryCodes = await confirmEnrol(trx, who.adminId, code, at);
        after = await totpEvent(trx, { by: who.adminId, adminId: who.adminId, action: "enrolled", detail: { forced: who.byToken } }, at);
        if (who.byToken) return { ...(await openAdminSession(trx, deps, who.adminId, client(request), at)), recoveryCodes };
        // Fable F2 (b): his other sessions were opened with a password only: they end (this one stays).
        await endAdminSessionsFor(trx, { adminId: who.adminId }, "two_factor_enrolled", at, who.sessionId ?? undefined);
        return { enrolledAt: at.toISOString(), recoveryCodes };
      })
      .catch(async (error: unknown) => {
        if (error instanceof ApiError && error.options.reason === "invalid_totp_code") await deps.db.insertInto("admin_sign_in_failures").values({ email: who.email, ip: request.ip ?? null, at }).execute();
        throw error;
      });
    if (after) await (after as () => Promise<void>)();
    return answer;
  });

  app.get(`${API_PREFIX}/admin/auth/totp`, async (request) => {
    const who = await authenticateAdmin(request, guard);
    const since = await enrolledAt(deps.db, who.subjectId);
    return { enrolled: since !== null, ...(since ? { enrolledAt: since.toISOString() } : {}), recoveryCodesLeft: await recoveryCodesLeft(deps.db, who.subjectId), required: await totpRequired(deps.db) };
  });

  const switchView = async () => {
    const row = await deps.db.selectFrom("admin_security_settings").selectAll().where("id", "=", 1).executeTakeFirst();
    return { required: row?.totp_required === true, ...(row ? { updatedAt: row.updated_at.toISOString() } : {}), ...(row?.updated_by ? { updatedBy: row.updated_by } : {}) };
  };
  app.get(`${API_PREFIX}/admin/security/two-factor`, async (request) => {
    await authenticateAdmin(request, guard);
    return switchView();
  });
  app.put(`${API_PREFIX}/admin/security/two-factor`, async (request) => {
    const who = await authenticateAdmin(request, guard);
    if (!isSuper(who)) throw new ApiError("forbidden", "Only a super admin can change this.", { reason: "missing_permission" });
    const body = parseBody(SwitchBody, request.body ?? {});
    const reason = body.required ? (body.reason === undefined ? null : needReason(body.reason)) : needReason(body.reason);
    // Fable F5: without the key nobody can set it up, so it can never be turned ON (explicitly, not by luck).
    if (body.required && !totpKeyConfigured()) throw unavailable();
    let after: (() => Promise<void>) | null = null;
    const result = await withSecondFactorFailures(deps.db, who.subjectId, request.ip, now(), () => runIdempotent(deps.db, idem(request, who.subjectId), async (trx) => {
      const at = now();
      // Only an enrolled super admin, with a fresh code of his own (also proves he can still sign in after turning it ON).
      if (!(await enrolledAt(trx, who.subjectId))) throw new ApiError("forbidden", "Set up two-step sign-in for your own account first.", { reason: "totp_not_enrolled" });
      // Fable F6: the one fresh-second-factor check (lock first; a wrong code is counted).
      await requireFreshSecondFactor(trx, who.subjectId, { totpCode: body.totpCode, recoveryCode: body.recoveryCode }, at);
      const before = await totpRequired(trx);
      const values = { totp_required: body.required, updated_at: at, updated_by: who.subjectId };
      await trx.insertInto("admin_security_settings").values({ id: 1, ...values }).onConflict((oc) => oc.column("id").doUpdateSet(values)).execute();
      // v0.18.226 P1 step 8 (Fable A1-A3, A6): never OFF while a zone or standard has card ON. Checked AFTER the upsert
      // (it holds the row lock a card publish reads FOR SHARE), so the two cannot both pass; the throw rolls back.
      if (!body.required && (await anyCardOnLive(trx))) throw new ApiError("conflict", TWO_FACTOR_NEEDED_FOR_CARD, { reason: "two_factor_needed_for_card" });
      // Fable F2 (a): sessions of admins without two-step sign-in were opened with a password only: they end now
      // (they sign in again and get the forced set-up). The caller is enrolled: his session stays.
      if (body.required && !before) await endAdminSessionsFor(trx, "not_enrolled", "two_factor_required", at);
      after = await totpEvent(trx, { by: who.subjectId, adminId: who.subjectId, action: body.required ? "required_on" : "required_off", detail: { before: { required: before }, after: { required: body.required }, ...(reason ? { reason } : {}) } }, at);
      return { status: 200, body: null };
    }));
    if (after && !result.replayed) await (after as () => Promise<void>)();
    return switchView();
  });

  app.post(`${API_PREFIX}/admin/agents/:adminId/totp/reset`, async (request, reply) => {
    const who = await authenticateAdmin(request, guard);
    if (!isSuper(who)) throw new ApiError("forbidden", "Only a super admin can do that.", { reason: "missing_permission" });
    const { adminId } = parseBody(AdminIdParam, request.params);
    // Like a setup link (audit Phase 4, P4-1): only an admin whose zones cover all of the target's may reset it, so a
    // Super admin limited to one zone cannot weaken an all-zones admin's sign-in.
    // Fable F4 (i): an unknown admin is 404 first (never a 403 that would tell a zone); then the zone rule.
    const target = await deps.db.selectFrom("admins").select("zone_ids").where("admin_id", "=", adminId).executeTakeFirst();
    if (target === undefined) throw notFound("No such admin.", "admin_not_found");
    if (!who.zones.includes("*") && (target.zone_ids === null || !target.zone_ids.every((z) => adminCoversZone(who, z)))) {
      throw new ApiError("forbidden", "This admin's zones are outside your scope.", { reason: "zone_out_of_scope" });
    }
    const body = parseBody(ResetBody, request.body ?? {});
    const reason = needReason(body.reason);
    if (adminId === who.subjectId) throw badRequest("Use a recovery code, or the server's admin command, for your own account.", "totp_reset_self");
    let after: (() => Promise<void>) | null = null;
    const result = await withSecondFactorFailures(deps.db, who.subjectId, request.ip, now(), () => runIdempotent(deps.db, idem(request, who.subjectId), async (trx) => {
      const at = now();
      if (!(await trx.selectFrom("admins").select("admin_id").where("admin_id", "=", adminId).executeTakeFirst())) throw notFound("No such admin.", "admin_not_found");
      await requireFreshSecondFactor(trx, who.subjectId, { totpCode: body.totpCode }, at);
      if (!(await removeTotp(trx, adminId))) throw new ApiError("conflict", "This admin has no two-step sign-in.", { reason: "totp_not_enrolled" });
      // Fable F2 (c): the target's sessions end with the reset.
      await endAdminSessionsFor(trx, { adminId }, "two_factor_reset", at);
      after = await totpEvent(trx, { by: who.subjectId, adminId, action: "reset", detail: { reason } }, at);
      return { status: 204, body: null };
    }));
    if (after && !result.replayed) await (after as () => Promise<void>)();
    return reply.code(204).send();
  });
}

/** The server CLI (src/admin/cli.ts totp-reset): for the single owner who lost his phone and his recovery codes. */
export async function resetTotpByEmail(db: AdminDeps["db"], email: string, now: Date): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    const row = await trx.selectFrom("admins").select("admin_id").where("email", "=", email.trim().toLowerCase()).executeTakeFirst();
    if (!row) return false;
    const gone = await removeTotp(trx, row.admin_id);
    if (gone) {
      await endAdminSessionsFor(trx, { adminId: row.admin_id }, "two_factor_reset", now);
      await totpEvent(trx, { by: null, adminId: row.admin_id, action: "reset", detail: { by: "server_cli" } }, now);
    }
    return gone;
  });
}
