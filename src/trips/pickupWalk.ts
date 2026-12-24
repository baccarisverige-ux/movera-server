import { contract } from "../contract/contract.js";
import { liveDocument } from "../config/service.js";
import type { Db } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { GOOGLE_ROUTES_URL, GOOGLE_TIMEOUT_MS_DEFAULT, parseGoogleDuration } from "../maps/googleRoutes.js";
import type { DailyGuard } from "../maps/googleBudget.js";
import { haversineKm, type LatLng } from "../maps/routing.js";

/**
 * Row 1058 (contract.json#walkToPickup, v0.18.257, owner decision 180): the rider's way to walk to the pickup point,
 * asked by GET /trips/{tripId}/pickup-walk while the driver is on the way. The server asks Google Routes with travelMode
 * WALK (the key never reaches the app); any failure is 503 walk_route_unavailable, never a straight-line guess.
 *
 * The rider's point is used for this one route only: it is not stored and never sent to the driver.
 * Google calls count in the existing daily budget as road lines of the re-route share (maps/googleBudget.ts), so a
 * walk can never take the first drive to a pickup's share; no new kind, no database step.
 */
export type WalkRoute = { polyline: string; distanceMeters: number; durationSeconds: number };
export interface Walker {
  /** Throws WalkUnavailable when no walking route can be given. */
  walk(from: LatLng, to: LatLng): Promise<WalkRoute>;
}

/** The provider failed, has no key, or its budget is used up. Carries only our own reason (never the request or key). */
export class WalkUnavailable extends Error {
  constructor(readonly reason: string) {
    super(`walking route: ${reason}`);
    this.name = "WalkUnavailable";
  }
}

const FIELD_MASK = "routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline";
const point = (p: LatLng) => ({ location: { latLng: { latitude: Number(p.lat), longitude: Number(p.lng) } } });

export class GoogleWalker implements Walker {
  constructor(
    private readonly apiKey: string,
    private readonly options: { fetch?: typeof fetch; timeoutMs?: number; daily?: DailyGuard } = {},
  ) {}

  async walk(from: LatLng, to: LatLng): Promise<WalkRoute> {
    if (this.options.daily !== undefined) {
      let allowed = false;
      try {
        allowed = await this.options.daily.take({ kind: "road_line", stage: "reroute" });
      } catch {
        allowed = false;
      }
      if (!allowed) throw new WalkUnavailable("daily_budget");
    }
    let response: Response;
    try {
      response = await (this.options.fetch ?? fetch)(GOOGLE_ROUTES_URL, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": this.apiKey, "x-goog-fieldmask": FIELD_MASK },
        // WALK takes no routingPreference (Google refuses one for walking).
        body: JSON.stringify({ origin: point(from), destination: point(to), travelMode: "WALK" }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? GOOGLE_TIMEOUT_MS_DEFAULT),
      });
    } catch (error) {
      const name = (error as { name?: string } | null)?.name;
      throw new WalkUnavailable(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
    }
    if (!response.ok) throw new WalkUnavailable(`status_${response.status}`);
    const json = (await response.json().catch(() => null)) as { routes?: Array<{ duration?: unknown; distanceMeters?: unknown; polyline?: { encodedPolyline?: unknown } }> } | null;
    const best = json?.routes?.[0];
    const seconds = parseGoogleDuration(best?.duration);
    // proto3 JSON leaves out a 0: a route with a duration and no distanceMeters is 0 m.
    const meters = best?.distanceMeters === undefined ? 0 : typeof best.distanceMeters === "number" && Number.isFinite(best.distanceMeters) ? Math.round(best.distanceMeters) : null;
    const polyline = best?.polyline?.encodedPolyline;
    if (!best || seconds === null || meters === null || typeof polyline !== "string" || polyline.length === 0) throw new WalkUnavailable("no_route");
    return { polyline, distanceMeters: meters, durationSeconds: seconds };
  }
}

type Defaults = { walkToPickupOn: boolean; walkToPickupMaxMeters: number };
const DEFAULTS = (contract as unknown as { configDefaults: Defaults }).configDefaults;
const PICKUP_PHASE: ReadonlySet<string> = new Set((contract as unknown as { onTrip: { routeChange: { beforePickupStatuses: string[] } } }).onTrip.routeChange.beforePickupStatuses);
export const WALK_MIN_GAP_MS = 30_000;

type Doc = Record<string, unknown>;
const isObject = (value: unknown): value is Doc => typeof value === "object" && value !== null && !Array.isArray(value);

/** The zone's walkToPickup { on, maxMeters } of its rider document; absent (an older document): on, 2000. */
export function walkSetting(document: Doc | null | undefined): { on: boolean; maxMeters: number } {
  const own = isObject(document?.["walkToPickup"]) ? (document["walkToPickup"] as Doc) : {};
  const on = typeof own["on"] === "boolean" ? own["on"] : DEFAULTS.walkToPickupOn;
  const max = own["maxMeters"];
  const maxMeters = typeof max === "number" && Number.isInteger(max) && max >= 100 && max <= 5000 ? max : DEFAULTS.walkToPickupMaxMeters;
  return { on, maxMeters };
}

/**
 * At most one ask per trip per 30 s (walk_too_soon). Kept per server copy, in memory: it only spares Google calls; a
 * second copy may answer one more ask in the same 30 s.
 */
export class WalkGap {
  private readonly last = new Map<string, number>();
  /** 0 = allowed (and counted); else the milliseconds still to wait. */
  take(tripId: string, nowMs: number): number {
    const before = this.last.get(tripId);
    if (before !== undefined && nowMs - before < WALK_MIN_GAP_MS) return WALK_MIN_GAP_MS - (nowMs - before);
    if (this.last.size > 10_000) {
      for (const [id, at] of this.last) if (nowMs - at >= WALK_MIN_GAP_MS) this.last.delete(id);
    }
    this.last.set(tripId, nowMs);
    return 0;
  }
}

export async function pickupWalk(db: Db, walker: Walker | null, gap: WalkGap, riderId: string, tripId: string, from: LatLng | null, now: Date): Promise<WalkRoute> {
  const trip = await db.selectFrom("trips").select(["rider_id", "status", "zone_id", "pickup"]).where("trip_id", "=", tripId).executeTakeFirst();
  if (!trip || trip.rider_id !== riderId) throw new ApiError("not_found", "No such trip.", { reason: "trip_not_found" });
  if (!from) throw new ApiError("invalid_request", "lat and lng are needed (the rider's point).", { reason: "invalid_body" });
  if (!PICKUP_PHASE.has(trip.status)) throw new ApiError("invalid_transition", "The way to walk is shown only while the driver is on the way.", { reason: "trip_not_live" });
  const setting = walkSetting((await liveDocument<Doc>(db, "rider_app_config", trip.zone_id))?.document);
  if (!setting.on) throw new ApiError("conflict", "The way to walk is not shown in this area.", { reason: "walk_to_pickup_off" });
  const pickup = trip.pickup as LatLng;
  const to = { lat: Number(pickup.lat), lng: Number(pickup.lng) };
  if (haversineKm(from, to) * 1000 > setting.maxMeters) throw new ApiError("conflict", "You are too far from the pickup point.", { reason: "walk_too_far" });
  const wait = gap.take(tripId, now.getTime());
  if (wait > 0) throw new ApiError("rate_limited", "Wait a moment and try again.", { reason: "walk_too_soon", retryAfterSeconds: Math.max(1, Math.ceil(wait / 1000)) });
  if (!walker) throw new ApiError("unavailable", "The way to walk is not available right now.", { reason: "walk_route_unavailable" });
  try {
    return await walker.walk(from, to);
  } catch (error) {
    if (error instanceof WalkUnavailable) throw new ApiError("unavailable", "The way to walk is not available right now.", { reason: "walk_route_unavailable" });
    throw error;
  }
}
