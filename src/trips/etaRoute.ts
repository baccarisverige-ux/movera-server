import { createHash } from "node:crypto";
import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import { googleBudgetOpen, type GoogleCallBudget } from "../maps/googleBudget.js";
import type { TripRow } from "../db/tripLog.js";
import { liveTrafficSettings, type LiveTrafficSettings } from "../maps/liveTraffic.js";
import { alongRoute, decodePolyline } from "../maps/polyline.js";
import { EstimateRouter, haversineKm, type LatLng, type Router } from "../maps/routing.js";
import { ownLineOf } from "../maps/ownTurns/leg.js";

/**
 * v0.18.163 (contract.json#liveTraffic.calls; owner 2026-11-25 "the cheapest method, about 2 Google calls per trip"):
 * the live ETA follows a stored Google route instead of asking a router every tick.
 *  - To the pickup: one Google call after accept (the first tick), driver position → pickup; its polyline is kept.
 *  - To the drop-off: the trip's quote polyline (trips.route_polyline), from boarding, with no call.
 *  - Each tick: the remaining metres along the route from the driver's position × the route's average speed.
 *  - A new call only when the driver is off the route (> offRouteMeters for > offRouteSeconds) or the arrival is
 *    more than behindMinutes later than the route planned.
 * Runs in the ETA timer's `prepare` (no transaction, no lock); the handler stores what it returns.
 */
export type EtaRoute = {
  target: "pickup" | "dropoff";
  polyline: string;
  meters: number;
  seconds: number;
  /** When the route was taken (its planned arrival = at + seconds). */
  at: string;
  /** First tick seen off the route, null while on it. */
  offSince: string | null;
  /** Google calls this trip's ETA made (for the logs / the cost check). */
  calls: number;
  /** Review round 3: the re-routes (Google calls after the first pickup route) this trip used; reroutesPerTrip caps it. */
  reroutes?: number;
  /** Review round 3: the straight distance from the car to the route's end when `best` was seen (wrong-way guard). */
  bestStraight?: number;
  /** v0.18.171 (googleRoadLines.riderEvent): the hash of the route last sent to the rider as TripEta.legRoute. */
  sent?: string;
  /**
   * route-eta-2026-12-01 (owner 2026-12-01 "the driver goes a wrong way and the route is NOT recalculated"): the
   * smallest remaining distance seen on this route. Driving away from the target ON the line (a U-turn, the wrong
   * direction of the same road) is never "off the route", so the remaining metres growing by more than
   * offRouteMeters counts as off the route too.
   */
  best?: number;
};

/** v0.18.171 (contract.json#googleRoadLines.spacing): at most one road-line Google call per trip leg per 60 s. */
export const ROAD_LINE_SPACING_MS = 60_000;

/** A short hash of the leg's route (target + polyline): a change sends TripEta.legRoute to the rider once. */
export const routeHash = (route: Pick<EtaRoute, "target" | "polyline">): string => createHash("sha256").update(`${route.target}|${route.polyline}`).digest("hex").slice(0, 16);

/** The stored Google route of this leg was taken less than 60 s ago (trips.eta_route.at, in the DB: every copy sees it). */
export function tooSoon(stored: unknown, target: "pickup" | "dropoff", now: Date): boolean {
  const r = asRoute(stored);
  return r !== null && r.target === target && now.getTime() - Date.parse(r.at) < ROAD_LINE_SPACING_MS;
}

/** The zone's country (the daily budget's report column). */
export async function zoneCountry(ex: Executor, zoneId: string): Promise<string | undefined> {
  return (await ex.selectFrom("zones").select("country").where("zone_id", "=", zoneId).executeTakeFirst())?.country;
}

/**
 * v0.18.171 (contract.json#googleRoadLines.counter; review #345 S1): claim one of the trip's Google slots BEFORE the
 * call, in ONE update under the cap and only for the trip's own driver, so parallel askers can never pass the cap.
 * True = claimed. A call that then brings nothing stored gives the slot back (releaseRouteCall).
 */
export async function claimRouteCall(ex: Executor, tripId: string, driverId: string, limit: RouteCallLimit): Promise<boolean> {
  // Fable round 6: ONE update claims the slot AND (for a re-route) the re-route count, under both limits, so parallel
  // askers can never pass them (was: route_reroutes counted only at the store, so 8 parallel asks could make 9 calls).
  //  - every call: google_route_calls < the safety ceiling (maxCallsPerTrip, default 20);
  //  - a re-route: route_reroutes < reroutesPerTrip; the first route of a leg (a new driver included) has no other limit.
  let q = ex
    .updateTable("trips")
    .set(limit.kind === "reroute" ? { google_route_calls: sql`google_route_calls + 1`, route_reroutes: sql`route_reroutes + 1` } : { google_route_calls: sql`google_route_calls + 1` })
    .where("trip_id", "=", tripId)
    .where("driver_id", "=", driverId)
    .where("google_route_calls", "<", limit.ceiling);
  if (limit.kind === "reroute") q = q.where("route_reroutes", "<", limit.reroutesPerTrip);
  const result = await q.executeTakeFirst();
  return Number(result.numUpdatedRows) === 1;
}

/** Fable rounds 5-6: what limits one Google road-line call. */
export type RouteCallLimit = { kind: "first_of_leg"; ceiling: number } | { kind: "reroute"; reroutesPerTrip: number; ceiling: number };

/** The limit for a call: the first route of a leg (no stored route for it) or a re-route, both under the ceiling. */
export function routeCallLimit(isReroute: boolean, roadLines: { reroutesPerTrip: number; maxCallsPerTrip: number }, target: "pickup" | "dropoff" = "dropoff"): RouteCallLimit {
  // Before boarding a quarter of the ceiling is kept: many pickup moves never use up the calls for the way to the drop-off.
  const ceiling = roadLines.maxCallsPerTrip - (target === "pickup" ? Math.floor(roadLines.maxCallsPerTrip / 4) : 0);
  return isReroute ? { kind: "reroute", reroutesPerTrip: roadLines.reroutesPerTrip, ceiling } : { kind: "first_of_leg", ceiling };
}

/**
 * Gives a claimed slot back when NO Google call was made with it (the router answered the estimate: breaker, budget,
 * failure); a re-route gives its count back too. Fable round 7: a call Google answered always stays counted, even when
 * its store loses the race, so the safety ceiling counts every real call.
 */
export async function releaseRouteCall(ex: Executor, tripId: string, reroute = false): Promise<void> {
  await ex
    .updateTable("trips")
    .set(reroute ? { google_route_calls: sql`greatest(google_route_calls - 1, 0)`, route_reroutes: sql`greatest(route_reroutes - 1, 0)` } : { google_route_calls: sql`greatest(google_route_calls - 1, 0)` })
    .where("trip_id", "=", tripId)
    .execute();
}

/**
 * v0.18.171 (contract.json#googleRoadLines.counter): store a NEW Google route (its slot already claimed with
 * claimRouteCall), only if the trip still holds the route it was worked out from and the caller is still its driver
 * (review #345 S2). GET /routes/driving and the ETA tick both write this way, so only one of them wins the same need;
 * the other writes nothing and gives its slot back. True = stored.
 */
export async function storeCountedRoute(ex: Executor, trip: Pick<TripRow, "trip_id" | "eta_route" | "route_polyline" | "pickup">, route: EtaRoute, driverId: string): Promise<boolean> {
  const result = await ex
    .updateTable("trips")
    // Fable round 6: the re-route count is claimed with the slot (claimRouteCall), never here.
    .set({ eta_route: JSON.stringify(route) })
    .where("trip_id", "=", trip.trip_id)
    .where("driver_id", "=", driverId)
    // Review round 3: compare the ROUTE the answer was worked out from (target, polyline, taken at), not the whole
    // object: the ETA tick rewrites its follow fields (best, offSince) every 30 s and must not make this write lose.
    .where(sql<boolean>`(eta_route->>'at') IS NOT DISTINCT FROM ${asRoute(trip.eta_route)?.at ?? null}::text`)
    .where(sql<boolean>`(eta_route->>'polyline') IS NOT DISTINCT FROM ${asRoute(trip.eta_route)?.polyline ?? null}::text`)
    // An answer for the pickup before a move is not kept.
    .where(sql<boolean>`pickup = ${JSON.stringify(trip.pickup)}::jsonb`)
    .where(sql<boolean>`route_polyline IS NOT DISTINCT FROM ${trip.route_polyline ?? null}::text`)
    .executeTakeFirst();
  return Number(result.numUpdatedRows) === 1;
}

/** Closer than this to the end of the route: no new Google call (review #328 F3). */
export const NEAR_END_METERS = 50;

/** `called`: the route is a NEW Google answer of this tick; its slot is claimed (claimRouteCall), the handler stores it or gives the slot back. */
export type EtaRoutePrepared = { kind: "eta_route"; target: "pickup" | "dropoff"; basis: string; route: EtaRoute | null; leg: { distanceMeters: number; durationSeconds: number; source: "google" | "estimate" }; called?: boolean; reroute?: boolean };

export const asRoute = (value: unknown): EtaRoute | null => {
  const r = value as Partial<EtaRoute> | null;
  return r && typeof r.polyline === "string" && typeof r.meters === "number" && typeof r.seconds === "number" && typeof r.at === "string" && (r.target === "pickup" || r.target === "dropoff") ? (r as EtaRoute) : null;
};

/** What this tick shows from `route` at `fix`, and whether Google must be asked again. */
export function followRoute(route: EtaRoute, fix: LatLng, now: Date, s: Pick<LiveTrafficSettings, "offRouteMeters" | "offRouteSeconds" | "behindMinutes">, ownLine: LatLng[] | null = null): { route: EtaRoute; remainingMeters: number; remainingSeconds: number; recall: boolean } {
  const points = decodePolyline(route.polyline);
  const along = alongRoute(points, fix);
  const { remainingMeters } = along;
  // contract.json#ownTurns.googleAsks (design point 6): while the leg is on OUR line (trips.turn_line), a car on that
  // line is not off the route; the time still comes from Google's line. Leaving both lines is off, as before.
  const offMeters = ownLine === null ? along.offMeters : Math.min(along.offMeters, alongRoute(ownLine, fix).offMeters);
  const speed = route.meters > 0 && route.seconds > 0 ? route.meters / route.seconds : 0;
  const remainingSeconds = speed > 0 ? remainingMeters / speed : 0;
  const end = points.length > 0 ? points[points.length - 1]! : fix;
  const straightNow = haversineKm(fix, end) * 1000;
  const better = route.best === undefined || remainingMeters < route.best;
  const best = better ? remainingMeters : route.best!;
  const bestStraight = better ? straightNow : (route.bestStraight ?? straightNow);
  // Review round 3: "away" needs the remaining distance along the line to grow AND the car to be farther from the end
  // in a straight line too; a route that runs back alongside itself (snap jumps) is no wrong way.
  const away = remainingMeters - best > s.offRouteMeters && straightNow - bestStraight > s.offRouteMeters / 2;
  const off = offMeters > s.offRouteMeters || away;
  const offSince = off ? (route.offSince ?? now.toISOString()) : null;
  // Review round 2: >= so a re-route lands on the tick offRouteSeconds after (the tick period is 30 s too).
  const offTooLong = offSince !== null && now.getTime() - Date.parse(offSince) >= s.offRouteSeconds * 1000;
  const planned = Date.parse(route.at) + route.seconds * 1000;
  const behind = now.getTime() + remainingSeconds * 1000 - planned > s.behindMinutes * 60_000;
  // Review #328 F3: almost there (or a 0 m route) never asks Google again.
  const near = remainingMeters < NEAR_END_METERS;
  return { route: { ...route, offSince, best: Math.round(best), bestStraight: Math.round(bestStraight) }, remainingMeters: Math.round(remainingMeters), remainingSeconds: Math.round(remainingSeconds), recall: !near && (offTooLong || behind || speed === 0) };
}

/**
 * The prepared ETA of one tick, or null when live traffic is off for the zone or the server has no Google router
 * (then the tick uses the estimate as before). `traffic` falls back to the estimate itself when Google fails.
 */
export async function prepareEtaRoute(ex: Executor, trip: TripRow, target: "pickup" | "dropoff", fix: LatLng, to: LatLng, now: Date, traffic: Router | undefined, via: LatLng[] = []): Promise<EtaRoutePrepared | null> {
  if (traffic === undefined) return null;
  const basis = etaRouteBasis(trip);
  const settings = await liveTrafficSettings(ex, trip.zone_id);
  if (!settings.on) return null;
  let route = asRoute(trip.eta_route);
  if (route !== null && route.target !== target) route = null;
  if (route === null && target === "dropoff" && trip.route_polyline) {
    // From boarding, the booked route of the quote: no call.
    route = { target, polyline: trip.route_polyline, meters: trip.distance_meters ?? 0, seconds: trip.duration_seconds ?? 0, at: now.toISOString(), offSince: null, calls: asRoute(trip.eta_route)?.calls ?? 0 };
  }
  let followed: ReturnType<typeof followRoute> | null = null;
  if (route !== null) {
    followed = followRoute(route, fix, now, settings, ownLineOf(trip, target));
    if (!followed.recall) return { kind: "eta_route", target, basis, route: followed.route, leg: { distanceMeters: followed.remainingMeters, durationSeconds: followed.remainingSeconds, source: "google" } };
  }
  // v0.18.171 (contract.json#googleRoadLines.atCap / spacing / dailyBudget): no call at the trip's cap (the quote
  // included), within 60 s of the stored route, or with the road-line budget used. Then the stored route is followed
  // (never the estimate jump while one exists); with none at all, the estimate as before.
  const ask: GoogleCallBudget = { kind: "road_line", stage: route === null && target === "pickup" ? "pickup" : "reroute" };
  // Fable rounds 5-6: the first route of a leg is always allowed (a new driver included); a re-route needs
  // route_reroutes < reroutesPerTrip; every call stays under the safety ceiling maxCallsPerTrip (default 20) and the
  // daily budget. Both limits are claimed in ONE update (claimRouteCall).
  // Fable round 4: the count is the TRIP's (route_reroutes); the first route of a leg (none stored for it yet, e.g.
  // the drop-off after an estimate quote) is never a re-route.
  const reroutesUsed = trip.route_reroutes ?? 0;
  const isReroute = route !== null;
  if (isReroute && reroutesUsed >= settings.roadLines.reroutesPerTrip) {
    if (followed !== null) return { kind: "eta_route", target, basis, route: followed.route, leg: { distanceMeters: followed.remainingMeters, durationSeconds: followed.remainingSeconds, source: "google" } };
    const estimate = await new EstimateRouter().route([fix, ...via, to]);
    return { kind: "eta_route", target, basis, route: null, leg: { distanceMeters: estimate.distanceMeters, durationSeconds: estimate.durationSeconds, source: "estimate" } };
  }
  const country = await zoneCountry(ex, trip.zone_id);
  if (country !== undefined) ask.country = country;
  // Review #345 S5: a DB error in the budget tables holds the call (no Google), never fails the tick.
  const budgetOpen = async () => {
    try {
      return await googleBudgetOpen(ex, ask, now);
    } catch {
      return false;
    }
  };
  const held = tooSoon(trip.eta_route, target, now) || !(await budgetOpen()) || trip.driver_id === null || !(await claimRouteCall(ex, trip.trip_id, trip.driver_id, routeCallLimit(isReroute, settings.roadLines, target)));
  if (held) {
    if (followed !== null) return { kind: "eta_route", target, basis, route: followed.route, leg: { distanceMeters: followed.remainingMeters, durationSeconds: followed.remainingSeconds, source: "google" } };
    const estimate = await new EstimateRouter().route([fix, ...via, to]);
    return { kind: "eta_route", target, basis, route: null, leg: { distanceMeters: estimate.distanceMeters, durationSeconds: estimate.durationSeconds, source: "estimate" } };
  }
  const calls = (route?.calls ?? asRoute(trip.eta_route)?.calls ?? 0) + 1;
  // Review #328 F4: to the drop-off through the stops still ahead, so a trip with stops is not "off the route" at once.
  const leg = await traffic.route([fix, ...via, to], { shape: false, budget: ask });
  if (leg.source !== "google" || !leg.polyline) await releaseRouteCall(ex, trip.trip_id, isReroute);
  if (leg.source === "google" && leg.polyline) {
    return { kind: "eta_route", target, basis, route: { target, polyline: leg.polyline, meters: leg.distanceMeters, seconds: leg.durationSeconds, at: now.toISOString(), offSince: null, calls, reroutes: reroutesUsed + (isReroute ? 1 : 0) }, leg: { distanceMeters: leg.distanceMeters, durationSeconds: leg.durationSeconds, source: "google" }, called: true, reroute: isReroute };
  }
  // v0.18.171 (atCap): Google refused (quota, budget, failure) while a stored route exists: keep following it.
  if (followed !== null) return { kind: "eta_route", target, basis, route: followed.route, leg: { distanceMeters: followed.remainingMeters, durationSeconds: followed.remainingSeconds, source: "google" } };
  // Google did not answer: the estimate for this tick; the next tick tries again (the breaker keeps that cheap).
  return { kind: "eta_route", target, basis, route: null, leg: { distanceMeters: leg.distanceMeters, durationSeconds: leg.durationSeconds, source: "estimate" } };
}

/** What the prepared tick was worked out from; the handler uses it only if the trip still holds the same (review #328 F6). */
export const etaRouteBasis = (trip: Pick<TripRow, "eta_route" | "route_polyline" | "pickup">): string => `${JSON.stringify(trip.eta_route ?? null)}|${trip.route_polyline ?? ""}|${JSON.stringify(trip.pickup)}`;

export const isEtaRoutePrepared = (value: unknown): value is EtaRoutePrepared => (value as { kind?: unknown } | null)?.kind === "eta_route";

/**
 * route-eta-2026-12-01 (owner: next-stop ETA for multi-stop): the seconds from the car to the next stop along the stored
 * route (remaining metres from the car minus remaining metres from the stop, at the route's average speed); null when
 * the stop is more than offMeters off the route or there is no speed.
 */
export function nextStopEta(route: Pick<EtaRoute, "polyline" | "meters" | "seconds">, fix: LatLng, stop: LatLng, offMeters = 200): { distanceMeters: number; etaSeconds: number } | null {
  const points = decodePolyline(route.polyline);
  if (points.length < 2) return null;
  const car = alongRoute(points, fix);
  const at = alongRoute(points, stop);
  const speed = route.meters > 0 && route.seconds > 0 ? route.meters / route.seconds : 0;
  if (speed === 0 || at.offMeters > offMeters) return null;
  const meters = Math.max(0, car.remainingMeters - at.remainingMeters);
  return { distanceMeters: Math.round(meters), etaSeconds: Math.round(meters / speed) };
}
