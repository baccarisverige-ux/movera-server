import type { FastifyRequest } from "fastify";
import { sql } from "kysely";
import { contract } from "../contract/contract.js";
import type { Executor } from "../db/db.js";
import { API_PREFIX } from "../http/prefix.js";
import { NOT_HELD } from "../reservations/view.js";
import { riderBlocked, suspendedError } from "../riders/moderation.js";
import { TERMINAL } from "../rules/transitions.js";
import { SESSION_REVOKED_CHANNEL, sessionCache } from "./sessionCache.js";

/**
 * v0.18.231 (contract.json#riderModeration.limitedSession): a blocked rider (paused or banned) may write to support and
 * see their account status, nothing else; a ride that is going when they are blocked is not cut off. The server decides
 * on every request from the rider as they are now; the `limited` in a sign-in answer is only news for the app.
 */
type Rules = { open: string[]; limits: { maxOpenTickets: number; messagesPerDay: number }; runningRide: { open: string[] }; bookedRide: { open: string[]; list?: { call: string; query: Record<string, string> } } };
const RULES = (contract as unknown as { riderModeration: { limitedSession: Rules } }).riderModeration.limitedSession;
export const LIMITED_SUPPORT = RULES.limits;

/** "GET /trips/{tripId}" and Fastify's "/trips/:tripId" as one key. */
const keyOf = (method: string, path: string) => `${method} ${path.replace(/\{\w+\}|:\w+/g, "*")}`;
const listOf = (rows: string[]) => new Set(rows.map((r) => keyOf(r.split(" ")[0]!, r.split(" ")[1]!)));
/**
 * A ride route without a ride id (GET /rider/trips/active, runningRide.active) is never refused: it gives the ride that
 * is going, else 204. With a 403 the rider app would keep an old copy of a ride.
 */
// 0.18.323 (contract.json#supportDesk.aiFirst.solvedCall): writing to support holds Yes and No under the AI's answer.
// POST /support/tickets/{ticketId}/solved stands in RULES.open since the contract copy 0.18.345; no longer named here by hand.
const OPEN = listOf([...RULES.open, ...RULES.runningRide.open.filter((route) => !route.includes("{"))]);
const RIDE_OPEN = listOf(RULES.runningRide.open);
/** v0.18.246 (bookedRide.open): what stays open for their own booked ride that has not started. */
const BOOKED_OPEN = listOf(RULES.bookedRide.open);
/**
 * v0.18.246 (bookedRide.list): the list of those rides, only when it is asked for with exactly this query. The answer
 * holds nothing else, whatever more is asked (trips/service.ts riderTrips, bookedOnly).
 */
const BOOKED_LIST = RULES.bookedRide.list;
const BOOKED_LIST_OPEN = listOf(BOOKED_LIST ? [BOOKED_LIST.call] : []);
const asksBookedList = (request: FastifyRequest): boolean => {
  if (!BOOKED_LIST || !BOOKED_LIST_OPEN.has(routeOf(request))) return false;
  const query = (request.query ?? {}) as Record<string, unknown>;
  return Object.entries(BOOKED_LIST.query).every(([name, value]) => query[name] === value);
};
/** SAFETY (0.18.239 runningRide.afterEnd): open for every ride of their own, also when it has just ended (left far from the destination): the route's own time rule decides, as for any rider. */
const SAFETY_OPEN = listOf(["POST /rider/trips/{tripId}/sos", "POST /rider/trips/{tripId}/ride-check"]);
const RIDE_STREAM = keyOf("GET", "/trips/{tripId}/events");

export const MODERATION_COLUMNS = ["status", "moderation_level", "moderation_reason", "moderation_until", "moderation_set_at"] as const;
type Moderation = Parameters<typeof riderBlocked>[0];

/** contract: a session that became limited is limited on every server copy within this time. */
export const LIMITED_WITHIN_MS = 5_000;

function routeOf(request: FastifyRequest): string {
  const url = request.routeOptions?.url ?? "";
  return url.startsWith(API_PREFIX) ? keyOf(request.method, url.slice(API_PREFIX.length)) : "";
}
export const openWhileBlocked = (request: FastifyRequest): boolean => OPEN.has(routeOf(request));

/** The ride a request is about, for the routes a blocked rider keeps for a ride that is going or booked. */
function rideOf(request: FastifyRequest): string | undefined {
  if (!RIDE_OPEN.has(routeOf(request)) && !BOOKED_OPEN.has(routeOf(request))) return undefined;
  const params = request.params as { tripId?: string; rideId?: string } | undefined;
  return params?.tripId ?? params?.rideId;
}
/** The ride whose live stream this request opens. */
export function rideStreamOf(request: FastifyRequest): string | undefined {
  return routeOf(request) === RIDE_STREAM ? (request.params as { tripId?: string }).tripId : undefined;
}

const NOT_GOING = ["draft", "quoted", ...TERMINAL];
/**
 * Is this trip (`trips` in the query) going now: asked for and not ended. A booked ride only when its driver is on the
 * way (their current trip, not one they hold for later).
 */
export const RIDE_GOING = sql<boolean>`(trips.status NOT IN (${sql.join(NOT_GOING)}) AND (trips.kind <> 'scheduled' OR (trips.status NOT IN ('requested', 'searching', 'offered') AND ${NOT_HELD})))`;

/** A booked ride that has neither started nor ended: every booked ride is this, going, or over. */
export const BOOKED_NOT_STARTED = sql<boolean>`(trips.kind = 'scheduled' AND trips.status NOT IN (${sql.join(NOT_GOING)}) AND NOT ${RIDE_GOING})`;

/**
 * Which of these rides of these riders are going now.
 */
export async function ridesGoing(ex: Executor, rides: readonly { riderId: string; tripId: string }[]): Promise<Set<string>> {
  if (rides.length === 0) return new Set();
  const rows = await ex
    .selectFrom("trips")
    .select(["trip_id", "rider_id"])
    .where("trip_id", "in", rides.map((r) => r.tripId))
    .where(RIDE_GOING)
    .execute();
  const own = new Set(rides.map((r) => `${r.riderId} ${r.tripId}`));
  return new Set(rows.filter((r) => own.has(`${r.rider_id} ${r.trip_id}`)).map((r) => r.trip_id));
}

const ownRide = async (ex: Executor, riderId: string, tripId: string): Promise<boolean> =>
  (await ex.selectFrom("trips").select("trip_id").where("trip_id", "=", tripId).where("rider_id", "=", riderId).executeTakeFirst()) !== undefined;

const ownBookedRide = async (ex: Executor, riderId: string, tripId: string): Promise<boolean> =>
  (await ex.selectFrom("trips").select("trip_id").where("trip_id", "=", tripId).where("rider_id", "=", riderId).where(BOOKED_NOT_STARTED).executeTakeFirst()) !== undefined;

/** Refuses a blocked rider's request, unless its route is on the closed list, belongs to the ride they are in, reads or cancels their booked ride, or is an SOS of their own ride. */
export async function assertOpenToRider(ex: Executor, request: FastifyRequest, riderId: string, rider: Moderation, now: Date): Promise<void> {
  if (!riderBlocked(rider, now) || openWhileBlocked(request) || asksBookedList(request)) return;
  const tripId = rideOf(request);
  if (tripId !== undefined && SAFETY_OPEN.has(routeOf(request)) && (await ownRide(ex, riderId, tripId))) return;
  if (tripId !== undefined && BOOKED_OPEN.has(routeOf(request)) && (await ownBookedRide(ex, riderId, tripId))) return;
  if (tripId !== undefined && RIDE_OPEN.has(routeOf(request)) && (await ridesGoing(ex, [{ riderId, tripId }])).has(tripId)) return;
  throw suspendedError(rider);
}

export async function moderationOf(ex: Executor, riderId: string): Promise<Moderation> {
  return (await ex.selectFrom("riders").select([...MODERATION_COLUMNS]).where("rider_id", "=", riderId).executeTakeFirst()) ?? {};
}

/** Inside the blocking transaction: every copy reads the rider again and ends their streams (NOTIFY at commit). */
export async function riderWasBlocked(ex: Executor, riderId: string, now: Date): Promise<void> {
  const rows = await ex.selectFrom("auth_sessions").select("session_id").where("actor", "=", "rider").where("subject_id", "=", riderId).where("revoked_at", "is", null).where("expires_at", ">", now).execute();
  for (const { session_id: sessionId } of rows) {
    sessionCache.forget(sessionId);
    await sql`SELECT pg_notify(${SESSION_REVOKED_CHANNEL}, ${JSON.stringify({ sessionId, limited: true })})`.execute(ex);
  }
}
