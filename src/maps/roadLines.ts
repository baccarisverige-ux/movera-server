import type { Db } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { STALE_AFTER_SECONDS } from "../drivers/service.js";
import { TERMINAL, type TripStatus } from "../rules/transitions.js";
import { etaTarget } from "../trips/eta.js";
import { NOT_HELD } from "../reservations/view.js";
import { asRoute, claimRouteCall, routeCallLimit, releaseRouteCall, storeCountedRoute, tooSoon, zoneCountry, type EtaRoute } from "../trips/etaRoute.js";
import { nextStopIndex, visitsOf } from "../trips/ride/stopClock.js";
import { googleBudgetOpen, type GoogleCallBudget } from "./googleBudget.js";
import { liveTrafficSettings } from "./liveTraffic.js";
import { alongRoute, cutFrom, decodePolyline } from "./polyline.js";
import { EstimateRouter, haversineKm, type LatLng, type Router } from "./routing.js";
import { ownLineOf } from "./ownTurns/leg.js";

/**
 * v0.18.171 (contract.json#googleRoadLines.navigation / trust / offRouteRule / calls / spacing / atCap; owner 2026-11-27
 * "Google on key screens"): the driver's road line for GET /routes/driving.
 *  - Only the caller's OWN active trip leg is routed and written; the origin is the asked first point only within 150 m
 *    of his stored position (at most 120 s old), else that stored position. No leg: the straight line; no (fresh)
 *    position: the stored route cut from the asked point (stored), else the straight line.
 *  - On the stored Google route (within a fixed 50 m): that route, cut at the car, no call (source stored).
 *  - Off it (or none): one Google call, under the trip cap (the quote included), the 60 s rule (eta_route.at, in the DB)
 *    and the daily road-line budget; the slot claimed before the call, then stored as trips.eta_route (source google).
 *  - Otherwise: the stored route cut (stored), else the straight line (estimate). Always code Ok, status 200.
 */
export const OFF_ROUTE_METERS = 50;
export const TRUST_METERS = 150;
export const CACHE_TTL_MS = 120_000;
/** route-eta-2026-12-01 (review): the most legs one cache keeps. */
export const MAX_CACHE_ENTRIES = 2000;
/** route-eta-2026-12-01 (review): the asked destination must be the active leg's target within this. */
export const LEG_MATCH_METERS = 150;

export type RoadLine = { source: "google" | "stored" | "estimate"; points: LatLng[]; distanceMeters: number; durationSeconds: number };

type CacheEntry = { at: number; line: RoadLine };

/**
 * contract.json#ownTurns: the leg an answer was made for (only for the caller's own active leg whose target or stop
 * he asked), so the own turns can be asked for the same leg: from `origin` through the stops ahead (`via`) to `to`;
 * `askedStop` = the index in `via` of the stop he asked, else null. `googleLine` = the kept Google line of the leg.
 */
export type LegInfo = { tripId: string; target: "pickup" | "dropoff"; origin: LatLng; via: LatLng[]; to: LatLng; askedStop: number | null; googleLine: (trip: TripRow) => LatLng[] | null };
type Out = { leg?: LegInfo };

/** Best effort, per server copy: trip + target + origin rounded to about 100 m, 120 s. The DB rules above are the real guards. */
export class RoadLineCache {
  private readonly entries = new Map<string, CacheEntry>();
  constructor(private readonly ttlMs = CACHE_TTL_MS) {}
  static key(tripId: string, target: string, origin: LatLng, to: LatLng): string {
    return `${tripId}|${target}|${origin.lat.toFixed(3)},${origin.lng.toFixed(3)}|${to.lat},${to.lng}`;
  }
  get(key: string, now: number): RoadLine | undefined {
    const hit = this.entries.get(key);
    if (hit === undefined) return undefined;
    if (now - hit.at > this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    return hit.line;
  }
  put(key: string, line: RoadLine, now: number): void {
    if (this.entries.size > MAX_CACHE_ENTRIES) for (const [k, v] of this.entries) if (now - v.at > this.ttlMs) this.entries.delete(k);
    this.entries.delete(key);
    this.entries.set(key, { at: now, line });
    // route-eta-2026-12-01 (review): a hard cap; the oldest entries go first (Map keeps insertion order).
    while (this.entries.size > MAX_CACHE_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
  }
  get size(): number {
    return this.entries.size;
  }
}

/**
 * route-eta-2026-12-01 (contract.json#routeEtaEverywhere.neverStraight): no road line = NO geometry (source estimate);
 * the distance and time of the estimate are still answered. A straight join is never sent as a route.
 */
const straight = async (points: LatLng[]): Promise<RoadLine> => {
  const leg = await new EstimateRouter().route(points);
  return { source: "estimate", points: [], distanceMeters: leg.distanceMeters, durationSeconds: leg.durationSeconds };
};

/** Review #345 M1: never a ride queued behind the current one, nor a booked ride held for later (NOT_HELD). */
/** The caller's own active trip with a leg to drive (to the pickup, or to the drop-off), or null. */
async function ownActiveLeg(db: Db, driverId: string): Promise<{ trip: TripRow; target: "pickup" | "dropoff" } | null> {
  const trips = await db.selectFrom("trips").selectAll().where("driver_id", "=", driverId).where("status", "not in", [...TERMINAL] as TripStatus[]).where(NOT_HELD).orderBy("created_at", "desc").limit(3).execute();
  for (const trip of trips) {
    const target = etaTarget(trip);
    if (target !== null) return { trip, target };
  }
  return null;
}

/** The stored Google route of this leg: trips.eta_route of the same target, else (to the drop-off) the booked quote route. */
function storedLeg(trip: TripRow, target: "pickup" | "dropoff"): { points: LatLng[]; meters: number; seconds: number } | null {
  const r = asRoute(trip.eta_route);
  if (r !== null && r.target === target) {
    const points = decodePolyline(r.polyline);
    if (points.length >= 2) return { points, meters: r.meters, seconds: r.seconds };
  }
  if (target === "dropoff" && trip.route_polyline) {
    const points = decodePolyline(trip.route_polyline);
    if (points.length >= 2) return { points, meters: trip.distance_meters ?? 0, seconds: trip.duration_seconds ?? 0 };
  }
  return null;
}

function cut(stored: { points: LatLng[]; meters: number; seconds: number }, origin: LatLng): RoadLine & { offMeters: number } {
  const c = cutFrom(stored.points, origin);
  const speed = stored.meters > 0 && stored.seconds > 0 ? stored.meters / stored.seconds : 0;
  return { source: "stored", points: c.points, distanceMeters: Math.round(c.remainingMeters), durationSeconds: speed > 0 ? Math.round(c.remainingMeters / speed) : 0, offMeters: c.offMeters };
}

export async function driverRoadLine(db: Db, driverId: string, asked: LatLng[], now: Date, traffic: Router | undefined, cache: RoadLineCache, log?: { warn(data: Record<string, unknown>, message: string): void }): Promise<RoadLine> {
  return (await driverRoadLineLeg(db, driverId, asked, now, traffic, cache, log)).line;
}

/** driverRoadLine with the leg it was made for (contract.json#ownTurns), null when it was no leg's answer. */
export async function driverRoadLineLeg(db: Db, driverId: string, asked: LatLng[], now: Date, traffic: Router | undefined, cache: RoadLineCache, log?: { warn(data: Record<string, unknown>, message: string): void }): Promise<{ line: RoadLine; leg: LegInfo | null }> {
  const out: Out = {};
  const line = await driverRoadLineOut(db, driverId, asked, now, traffic, cache, log, out);
  return { line, leg: out.leg ?? null };
}

async function driverRoadLineOut(db: Db, driverId: string, asked: LatLng[], now: Date, traffic: Router | undefined, cache: RoadLineCache, log: { warn(data: Record<string, unknown>, message: string): void } | undefined, out: Out): Promise<RoadLine> {
  const active = await ownActiveLeg(db, driverId);
  if (active === null) return straight(asked);
  const { trip, target } = active;
  // route-eta-2026-12-01 (review): the active leg only when the asked destination IS that leg's target; any other asked
  // route (destination mode, a preview) gets no Google call and no geometry.
  const legTarget = (target === "pickup" ? trip.pickup : trip.dropoff) as LatLng;
  const askedEnd = asked[asked.length - 1]!;
  // Review round 2 (multi-stop): on the way to the drop-off the driver app asks car -> NEXT STOP; a stop still ahead
  // matches too, and the answer is the leg's road line cut at that stop.
  const stopsAhead = (() => {
    if (target !== "dropoff") return [] as LatLng[];
    const all = (Array.isArray(trip.stops) ? (trip.stops as LatLng[]) : []).map((p) => ({ lat: p.lat, lng: p.lng }));
    const next = nextStopIndex(all.length, visitsOf({ stop_visits: trip.stop_visits }));
    return next === null ? [] : all.slice(next);
  })();
  const stopEnd = stopsAhead.find((s) => haversineKm(askedEnd, s) * 1000 <= LEG_MATCH_METERS) ?? null;
  if (stopEnd === null && haversineKm(askedEnd, { lat: legTarget.lat, lng: legTarget.lng }) * 1000 > LEG_MATCH_METERS) return straight(asked);
  const line = await legRoadLine(db, driverId, trip, target, asked, now, traffic, cache, log, out);
  if (out.leg !== undefined && stopEnd !== null) out.leg.askedStop = stopsAhead.indexOf(stopEnd);
  return stopEnd === null ? line : untilStop(line, stopEnd);
}

/** Review round 2: [line] up to the point nearest [stop] (distance and time in proportion); no geometry stays none. */
export function untilStop(line: RoadLine, stop: LatLng): RoadLine {
  if (line.points.length < 2) return line;
  const full = alongRoute(line.points, line.points[0]!).remainingMeters;
  const fromStop = alongRoute(line.points, stop).remainingMeters;
  let best = 0;
  let bestD = Infinity;
  line.points.forEach((p, i) => {
    const d = haversineKm(p, stop);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  });
  const points = [...line.points.slice(0, best + 1), stop];
  const share = full > 0 ? Math.max(0, Math.min(1, (full - fromStop) / full)) : 1;
  return { source: line.source, points: points.length > 2 ? points : [], distanceMeters: Math.round(line.distanceMeters * share), durationSeconds: Math.round(line.durationSeconds * share) };
}

async function legRoadLine(db: Db, driverId: string, trip: TripRow, target: "pickup" | "dropoff", asked: LatLng[], now: Date, traffic: Router | undefined, cache: RoadLineCache, log: { warn(data: Record<string, unknown>, message: string): void } | undefined, out: Out): Promise<RoadLine> {
  const fix = await db.selectFrom("driver_locations").select(["lat", "lng", "received_at"]).where("driver_id", "=", driverId).executeTakeFirst();
  const first = asked[0]!;
  const stored = storedLeg(trip, target);
  // contract.json#ownTurns: the same leg, through the stops still ahead, for the own turns.
  const to = (target === "pickup" ? trip.pickup : trip.dropoff) as LatLng;
  const stops = (Array.isArray(trip.stops) ? (trip.stops as LatLng[]) : []).map((p) => ({ lat: p.lat, lng: p.lng }));
  const next = target === "dropoff" ? nextStopIndex(stops.length, visitsOf({ stop_visits: trip.stop_visits })) : null;
  const via = next === null ? [] : stops.slice(next);
  const noteLeg = (origin: LatLng): void => {
    out.leg = { tripId: trip.trip_id, target, origin, via, to: { lat: to.lat, lng: to.lng }, askedStop: null, googleLine: (fresh) => storedLeg(fresh, target)?.points ?? null };
  };
  noteLeg(first);
  // No position, or one older than 120 s (review #345): the stored line cut from the asked point, no call, nothing written.
  if (!fix || now.getTime() - fix.received_at.getTime() > STALE_AFTER_SECONDS * 1000) return stored !== null ? strip(cut(stored, first)) : straight(asked);
  const at = { lat: fix.lat, lng: fix.lng };
  const origin = haversineKm(first, at) * 1000 <= TRUST_METERS ? first : at;
  noteLeg(origin);

  const onLine = stored !== null ? cut(stored, origin) : null;
  if (onLine !== null && onLine.offMeters <= OFF_ROUTE_METERS) return strip(onLine);
  // contract.json#ownTurns.googleAsks (design point 6): while the leg is on OUR line, a car on that line is not off the
  // line; Google's kept line cut at the car is answered (its numbers), no Google call. Leaving both asks as before.
  const own = ownLineOf(trip, target);
  if (onLine !== null && own !== null && cutFrom(own, origin).offMeters <= OFF_ROUTE_METERS) return strip(onLine);
  const fallback = async () => (onLine !== null ? strip(onLine) : straight([origin, ...asked.slice(1)]));

  const key = RoadLineCache.key(trip.trip_id, target, origin, (target === "pickup" ? trip.pickup : trip.dropoff) as LatLng);
  const hit = cache.get(key, now.getTime());
  if (hit !== undefined) return { ...hit, source: "stored" };

  if (traffic === undefined) return fallback();
  const settings = await liveTrafficSettings(db, trip.zone_id);
  if (!settings.roadLines.on) return fallback();
  // Fable round 5: no google_route_calls cap (see etaRoute.ts routeCallLimit).
  if (tooSoon(trip.eta_route, target, now)) return fallback();
  // Review round 3 (owner: 8 re-routes per trip): re-routes counted on their own.
  // Fable round 4: the TRIP's count (route_reroutes); the first route of a leg (none stored) is never a re-route.
  const isReroute = stored !== null;
  if (isReroute && (trip.route_reroutes ?? 0) >= settings.roadLines.reroutesPerTrip) return fallback();
  const ask: GoogleCallBudget = { kind: "road_line", stage: target === "pickup" && asRoute(trip.eta_route)?.target !== "pickup" ? "pickup" : "reroute" };
  const country = await zoneCountry(db, trip.zone_id);
  if (country !== undefined) ask.country = country;
  // Review #345: a DB error in the budget tables answers stored or estimate, no Google call, never an error answer.
  let open: boolean;
  try {
    open = await googleBudgetOpen(db, ask, now);
  } catch {
    log?.warn({ googleRoutes: "daily_budget_error", kind: "road_line" }, "Google Routes daily budget check failed");
    open = false;
  }
  if (!open) return fallback();

  // The leg's target, through the stops still ahead (as the ETA tick asks): `to` and `via` above.
  // Review #345 S1: the trip-cap slot is claimed BEFORE the call, so parallel asks never pass the cap.
  if (!(await claimRouteCall(db, trip.trip_id, driverId, routeCallLimit(isReroute, settings.roadLines, target)))) return fallback();
  const leg = await traffic.route([origin, ...via, { lat: to.lat, lng: to.lng }], { budget: ask });
  if (leg.source !== "google" || !leg.polyline) {
    await releaseRouteCall(db, trip.trip_id, isReroute);
    return fallback();
  }
  const previous = asRoute(trip.eta_route);
  const route: EtaRoute = { target, polyline: leg.polyline, meters: leg.distanceMeters, seconds: leg.durationSeconds, at: now.toISOString(), offSince: null, calls: (previous?.calls ?? 0) + 1, reroutes: (trip.route_reroutes ?? 0) + (isReroute ? 1 : 0) };
  // ONE update: the route and the trip counter, only if the trip still holds what this was worked out from.
  // Fable round 7: the call was made: it stays counted even if the store loses the race.
  await storeCountedRoute(db, trip, route, driverId);
  const points = leg.points && leg.points.length >= 2 ? leg.points : decodePolyline(leg.polyline);
  const line: RoadLine = { source: "google", points, distanceMeters: leg.distanceMeters, durationSeconds: leg.durationSeconds };
  cache.put(key, line, now.getTime());
  return line;
}

const strip = (line: RoadLine & { offMeters?: number }): RoadLine => ({ source: line.source, points: line.points, distanceMeters: line.distanceMeters, durationSeconds: line.durationSeconds });

/** route-eta-2026-12-01 (review): the first call of the pickup leg counts under maxCallsPerTrip, every later one is a re-route. */
