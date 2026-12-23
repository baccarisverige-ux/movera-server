import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate } from "../auth/guard.js";
import { liveDocument } from "../config/service.js";
import { walkToPickupOf } from "../config/walkToPickup.js";
import type { Db } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import type { WalkRouter } from "../maps/googleWalk.js";
import { haversineKm } from "../maps/routing.js";
import { DRIVER_ASSIGNED, RIDER_ONBOARD, TERMINAL, type TripStatus } from "../rules/transitions.js";
import { readOwnTrip } from "./commands.js";

/**
 * v0.18.257 (contract.json#walkToPickup; owner decision 180): GET /trips/{tripId}/pickup-walk?lat=&lng=, the walking
 * route from the rider's point to the trip's pickup, for the trip's own rider (anyone else: 404 trip_not_found).
 * The server asks Google Routes for the WALK route (maps/googleWalk.ts); the app holds no key.
 *
 * In order: the trip is between accept and pickup (the live-location window), else 409 invalid_transition
 * trip_not_live; the zone's walkToPickup.on, else 409 conflict walk_to_pickup_off; the straight distance at most
 * walkToPickup.maxMeters, else 409 conflict walk_too_far; one ask per 30 s per trip, else 429 rate_limited
 * walk_too_soon; then Google, and no answer is 503 unavailable walk_route_unavailable (never a straight-line guess).
 * Refused asks never reach Google. Read-only: nothing is written.
 */
export const PICKUP_WALK_EVERY_SECONDS = 30;

export type PickupWalkDeps = { db: Db; jwtSecret: string; walk: WalkRouter | null; clock?: () => Date };

const Query = z.object({ lat: z.coerce.number().min(-90).max(90), lng: z.coerce.number().min(-180).max(180) });
const Params = z.object({ tripId: z.string().min(1).max(64) });

/**
 * The spacing per trip, per server copy (as the live-location spacing: a phone talks to one copy at a time; a retry on
 * another copy at worst lets one extra ask through). Entries older than the spacing are dropped as the map grows.
 */
const lastAsk = new Map<string, number>();
function spacingCheck(tripId: string, nowMs: number): void {
  const minMs = PICKUP_WALK_EVERY_SECONDS * 1000;
  const last = lastAsk.get(tripId);
  if (last !== undefined && nowMs - last < minMs) {
    throw new ApiError("rate_limited", "Wait a moment before asking for the walking route again.", { reason: "walk_too_soon", retryAfterSeconds: Math.max(1, Math.ceil((minMs - (nowMs - last)) / 1000)) });
  }
  lastAsk.set(tripId, nowMs);
  if (lastAsk.size > 10_000) for (const [k, at] of lastAsk) if (nowMs - at > minMs) lastAsk.delete(k);
}
/** Tests only. */
export function resetPickupWalkSpacing(): void {
  lastAsk.clear();
}

const pointOf = (value: unknown): { lat: number; lng: number } | null => {
  const p = value as { lat?: unknown; lng?: unknown } | null;
  return typeof p?.lat === "number" && typeof p?.lng === "number" ? { lat: p.lat, lng: p.lng } : null;
};

export async function pickupWalkRoutes(app: FastifyInstance, deps: PickupWalkDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = deps.clock ?? (() => new Date());

  app.get(`${API_PREFIX}/trips/:tripId/pickup-walk`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const { tripId } = parseBody(Params, request.params);
    // The trip is looked up first: another rider gets 404, never a body error.
    const trip = await readOwnTrip(deps.db, tripId, { actor: "rider", subjectId: who.subjectId });
    const at = parseBody(Query, request.query);
    const status = trip.status as TripStatus;
    if (!DRIVER_ASSIGNED.has(status) || RIDER_ONBOARD.has(status) || TERMINAL.has(status)) {
      throw new ApiError("invalid_transition", "The walking route is shown only while the driver is on the way.", { reason: "trip_not_live" });
    }
    const setting = walkToPickupOf((await liveDocument<Record<string, unknown>>(deps.db, "rider_app_config", trip.zone_id))?.document);
    if (!setting.on) throw new ApiError("conflict", "The walking route is off in this area.", { reason: "walk_to_pickup_off" });
    const pickup = pointOf(trip.pickup);
    if (pickup === null) throw new ApiError("invalid_transition", "This trip has no pickup point.", { reason: "trip_not_live" });
    if (haversineKm(at, pickup) * 1000 > setting.maxMeters) {
      throw new ApiError("conflict", "You are too far from the pickup to show a walking route.", { reason: "walk_too_far" });
    }
    spacingCheck(trip.trip_id, now().getTime());
    const route = deps.walk === null ? null : await deps.walk.walk(at, pickup);
    if (route === null) throw new ApiError("unavailable", "The walking route cannot be shown right now.", { reason: "walk_route_unavailable" });
    return route;
  });
}
