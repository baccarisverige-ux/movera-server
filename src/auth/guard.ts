import type { FastifyRequest } from "fastify";
import type { Executor } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { verifyAccessToken, type Actor } from "./jwt.js";
import { endAdminSessions, endedReason, REFRESH_TTL_MS, sessionIsActive } from "./service.js";
import { noteStreamOwner } from "../realtime/sessionWatch.js";
import { sessionCache } from "./sessionCache.js";
import { assertOpenToRider, LIMITED_WITHIN_MS, moderationOf, openWhileBlocked, rideStreamOf } from "./limitedSession.js";
import { riderBlocked } from "../riders/moderation.js";

/** Who is calling, from the access token (contract: actor and ids come from the token, never from the body). */
export type Principal = { actor: Actor; subjectId: string; sessionId: string; zones: string[]; role?: string; perms?: string[]; preview?: true; /** v0.18.231: a blocked rider, on a route that is open to them. */ limited?: true };

/** v0.18.25 (contract.json#previewSession): what a preview token may call — reads only. */
const PREVIEW_METHODS = new Set(["GET", "HEAD"]);

/** "limited": a blocked rider (contract.json#riderModeration.limitedSession). */
type SessionState = "full" | "limited";

export type GuardDeps = { db: Executor; jwtSecret: string; clock?: () => Date };

function bearer(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (typeof header !== "string") return undefined;
  const match = /^Bearer ([A-Za-z0-9_\-.]+)$/.exec(header.trim());
  return match?.[1];
}

/**
 * TEN OF TEN, point 5: what the common check (commonCheck.ts) has just read for this very request, so the road's own
 * check right after it does not read the same rows again. Kept by the request object itself (never by token, never for
 * another request), only when the sign-in was good, and taken once: a later check in the same request reads again.
 */
const justRead = new WeakMap<FastifyRequest, { sessionId: string; session: SessionState }>();

function takeJustRead(request: FastifyRequest, sessionId: string): SessionState | undefined {
  const read = justRead.get(request);
  justRead.delete(request);
  return read?.sessionId === sessionId ? read.session : undefined;
}

/**
 * 401 unauthenticated when the token is missing, wrong, expired, or its session was ended (sign-out takes effect
 * at once, not after the token's 15 minutes); 403 forbidden when this actor may not call the operation.
 */
export async function authenticate(
  request: FastifyRequest,
  deps: GuardDeps,
  actors: readonly Actor[],
  options: { allowEndedSession?: boolean; /** Only the common check. */ forOwnCheck?: true } = {},
): Promise<Principal> {
  const token = bearer(request);
  if (token === undefined) throw new ApiError("unauthenticated", "Please sign in.", { reason: "token_missing" });
  const now = deps.clock?.() ?? new Date();
  // Sign-out accepts an expired token, but only one young enough that its session could still be alive.
  const grace = options.allowEndedSession === true ? REFRESH_TTL_MS / 1000 : 0;
  const result = verifyAccessToken(token, deps.jwtSecret, now, grace);
  if (!result.ok) throw new ApiError("unauthenticated", "Please sign in again.", { reason: result.reason === "expired" ? "token_expired" : "token_invalid" });
  const { claims } = result;
  if (!actors.includes(claims.actor)) throw new ApiError("forbidden", "This app cannot do that.", { reason: "wrong_actor" });
  if (claims.pv === true) {
    // An admin's preview of the real app (owner P1/P2): it reads the live server, never writes. No session row:
    // the token lives 15 minutes and cannot be refreshed. Only rider / driver tokens can be previews.
    if (claims.actor === "admin") throw new ApiError("unauthenticated", "Please sign in again.", { reason: "token_invalid" });
    if (!PREVIEW_METHODS.has(request.method.toUpperCase())) throw new ApiError("forbidden", "Preview – not sent.", { reason: "preview_blocked" });
    // B1.15: a preview's stream ends at the token's own end (no session row to re-check).
    noteStreamOwner(request, { sessionId: claims.sid, actor: claims.actor, previewEndsAt: claims.exp * 1000 });
    return { actor: claims.actor, subjectId: claims.sub, sessionId: claims.sid, zones: claims.zones, preview: true };
  }
  const read = options.allowEndedSession === true ? undefined : takeJustRead(request, claims.sid);
  const session = options.allowEndedSession === true ? "full" : read ?? await sessionActive(deps.db, request, claims, now);
  if (session === false) {
    // v0.18.14 (one phone at a time) and v0.18.149 (admin sign-out): the phone hears why.
    const ended = await deps.db.selectFrom("auth_sessions").select("revoked_reason").where("session_id", "=", claims.sid).executeTakeFirst();
    throw new ApiError("unauthenticated", "Please sign in again.", { reason: endedReason(ended?.revoked_reason) });
  }
  // v0.18.231: signing out and the like also work on an ended session; the closed list counts there too.
  if (claims.actor === "rider" && options.allowEndedSession === true && !openWhileBlocked(request)) await assertOpenToRider(deps.db, request, claims.sub, await moderationOf(deps.db, claims.sub), now);
  // Step 38 (owner Q42): an admin's rights live in the token, so a role change or a deactivation ends every session
  // of that admin at once, however the row was changed (route, CLI or hand); one select by primary key.
  if (claims.actor === "admin" && options.allowEndedSession !== true && read === undefined) await assertAdminUnchanged(deps.db, claims.sub, claims.role, now);
  if (options.forOwnCheck === true && options.allowEndedSession !== true) justRead.set(request, { sessionId: claims.sid, session });
  // B1.15 (Q76): a stream opened by this request is re-checked against this session row (and admin role) while open.
  noteStreamOwner(request, { sessionId: claims.sid, actor: claims.actor, ...(claims.role !== undefined ? { role: claims.role } : {}), ...rideStream(request, claims.actor, claims.sub) });
  return {
    actor: claims.actor,
    subjectId: claims.sub,
    sessionId: claims.sid,
    zones: claims.zones,
    ...(session === "limited" ? { limited: true as const } : {}),
    ...(claims.role !== undefined ? { role: claims.role, perms: claims.perms ?? [] } : {}),
  };
}

/**
 * S4c fix 3 (auth/sessionCache.ts): a rider / driver session read active less than SESSION_CACHE_MS ago on this copy
 * is not read again; every revoke forgets it here and on every copy (NOTIFY at commit). Admin sessions: always read.
 *
 * v0.18.231 (contract.json#riderModeration.limitedSession): a rider's own state comes in the same read. Only "active and
 * not blocked" is kept, for at most LIMITED_WITHIN_MS; a blocked rider is read again on every request, and refused here,
 * before any route runs, unless the route is on the closed list.
 */
async function sessionActive(db: Executor, request: FastifyRequest, claims: { actor: Actor; sid: string; sub: string }, now: Date): Promise<false | SessionState> {
  const { actor, sid: sessionId } = claims;
  if (actor === "rider") return riderSessionActive(db, request, claims, now);
  const cached = sessionCache.cachesActor(actor);
  if (cached && sessionCache.active(sessionId, now.getTime())) return "full";
  if (!cached || sessionCache.ms <= 0) return (await sessionIsActive(db, sessionId, now)) && "full";
  const row = await db.selectFrom("auth_sessions").select(["revoked_at", "expires_at"]).where("session_id", "=", sessionId).executeTakeFirst();
  const active = row !== undefined && row.revoked_at === null && row.expires_at.getTime() > now.getTime();
  if (active) sessionCache.put(sessionId, now.getTime(), row.expires_at.getTime());
  return active && "full";
}

async function riderSessionActive(db: Executor, request: FastifyRequest, claims: { sid: string; sub: string }, now: Date): Promise<false | SessionState> {
  const at = now.getTime();
  if (sessionCache.active(claims.sid, at)) return "full";
  const row = await db
    .selectFrom("auth_sessions as s")
    .leftJoin("riders as r", "r.rider_id", "s.subject_id")
    .select(["s.revoked_at", "s.expires_at", "r.status", "r.moderation_level", "r.moderation_reason", "r.moderation_until", "r.moderation_set_at"])
    .where("s.session_id", "=", claims.sid)
    .executeTakeFirst();
  if (row === undefined || row.revoked_at !== null || row.expires_at.getTime() <= at) return false;
  const rider = { ...row, status: row.status ?? undefined };
  if (!riderBlocked(rider, now)) {
    sessionCache.put(claims.sid, at, Math.min(row.expires_at.getTime(), at + LIMITED_WITHIN_MS));
    return "full";
  }
  await assertOpenToRider(db, request, claims.sub, rider, now);
  return "limited";
}

/** The ride a rider's live trip stream belongs to: it stays open for a blocked rider while that ride is going. */
function rideStream(request: FastifyRequest, actor: Actor, riderId: string): { ride?: { riderId: string; tripId: string } } {
  const tripId = actor === "rider" ? rideStreamOf(request) : undefined;
  return tripId === undefined ? {} : { ride: { riderId, tripId } };
}

async function assertAdminUnchanged(db: Executor, adminId: string, tokenRole: string | undefined, now: Date): Promise<void> {
  const row = await db.selectFrom("admins").select(["role", "active"]).where("admin_id", "=", adminId).executeTakeFirst();
  if (row !== undefined && row.active && row.role === tokenRole) return;
  await endAdminSessions(db, adminId, now, row === undefined || !row.active ? "admin_deactivated" : "role_changed");
  throw new ApiError("unauthenticated", "Please sign in again.", { reason: "session_ended" });
}

/** An admin with this permission (contract x-permission); 403 forbidden, reason missing_permission, otherwise. */
export async function authenticateAdmin(request: FastifyRequest, deps: GuardDeps, permission?: string): Promise<Principal> {
  const who = await authenticate(request, deps, ["admin"]);
  if (permission !== undefined && !(who.perms ?? []).includes(permission)) {
    throw new ApiError("forbidden", "You do not have permission to do that.", { reason: "missing_permission" });
  }
  return who;
}

/** May this admin act in this zone? ("*" = every zone.) */
export function adminCoversZone(who: Principal, zoneId: string): boolean {
  return who.zones.includes("*") || who.zones.includes(zoneId);
}

/**
 * v0.18.171 (contract.json#googleRoadLines.budgetSetting): does this admin cover EVERY country Movera has a zone in?
 * ("*" = yes; else at least one zone of each country.) The global Google budget is changed only by such an admin.
 */
export async function adminCoversAllCountries(ex: Executor, who: Principal): Promise<boolean> {
  if (who.zones.includes("*")) return true;
  const zones = await ex.selectFrom("zones").select(["zone_id", "country"]).execute();
  // Review #345 S4: no zones at all proves nothing.
  if (zones.length === 0) return false;
  const countries = new Set(zones.map((z) => z.country));
  const covered = new Set(zones.filter((z) => who.zones.includes(z.zone_id)).map((z) => z.country));
  return [...countries].every((c) => covered.has(c));
}
