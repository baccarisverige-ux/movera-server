import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { authenticate } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import { schemaProblem } from "../contract/schemas.js";
import { ApiError, badRequest } from "../http/errors.js";
import { API_PREFIX } from "../http/prefix.js";
import { PlacesUnavailable, type Places } from "./places.js";
import type { LatLng, Router } from "./routing.js";
import { decodePolyline } from "./polyline.js";
import { driverRoadLineLeg, RoadLineCache } from "./roadLines.js";
import { routedByOf, withOwnTurns } from "./ownTurns/answer.js";
import type { OwnRouteServer } from "./ownTurns/server.js";
import { etaTarget } from "../trips/eta.js";
import { TERMINAL, type TripStatus } from "../rules/transitions.js";
import { zoneAt } from "../config/zoneLookup.js";
import { countryLanguage } from "../notifications/noticeLanguage.js";
import { liveTrafficSettings } from "./liveTraffic.js";
import { contractAtLeast } from "../drivers/reminders.js";

/** contract §10: /locations/autocomplete, /geocode, /reverse-geocode, /routes, /routes/driving/{coordinates}. Read-only: no Idempotency-Key. */

/** v0.18.171 (contract.json#googleRoadLines): `traffic` = the Google router (app.ts trafficRoads) for the driver's road line. */
/** ownRoutes (contract.json#ownTurns.connection): our own route server, only for the driver's line and turns; unset = as before. */
export type MapsDeps = { db: Db; jwtSecret: string; places: Places; router: Router; traffic?: Router; osrmUrl?: string; ownRoutes?: OwnRouteServer; clock?: () => Date };

const LANGUAGES = ["sv", "en", "fr"];
const NAV_PER_MINUTE = 30;
/**
 * Review round 2 (contract.json#routeEtaEverywhere.oldApps): an app that says it is older than 0.18.194 (an
 * X-Contract-Version header below it) may index points[0] and fail on an empty route, so it still gets the asked points
 * where a new app gets no geometry. No header = a new client (empty).
 */
export const EMPTY_GEOMETRY_SINCE = "0.18.194";
export const wantsLegacyGeometry = (header: unknown): boolean => header !== undefined && !contractAtLeast(header, EMPTY_GEOMETRY_SINCE);
/** route-eta-2026-12-01 (review): Google calls one caller may make through POST /routes per hour. */
export const POST_ROUTES_PER_HOUR = 20;
/** Review round 2: the most callers the per-caller rate maps keep. */
export const MAX_TRACKED_CALLERS = 5000;

function check(schema: string, body: unknown): void {
  const problem = schemaProblem(schema, body);
  if (problem === null) return;
  if (/latitude|longitude|\/lat|\/lng/.test(problem)) throw badRequest(`Coordinates are not valid: ${problem}.`, "invalid_coordinates");
  throw badRequest(`The request is not valid: ${problem}.`, "invalid_body");
}

const unavailable = () => new ApiError("unavailable", "Address search is not available right now.", { reason: "maps_unavailable", retryAfterSeconds: 30 });

export async function mapsRoutes(app: FastifyInstance, deps: MapsDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  // One provider session per rider: typing then picking a suggestion is billed as one search.
  const sessions = new Map<string, string>();
  const navCalls = new Map<string, number[]>();
  const roadLineCache = new RoadLineCache();
  const postRouteCache = new RoadLineCache(30 * 60_000);
  const postRouteCalls = new Map<string, number[]>();

  async function language(request: FastifyRequest, actor: string, subjectId: string): Promise<string> {
    const header = request.headers["accept-language"];
    const asked = typeof header === "string" ? header.split(",")[0]?.trim().slice(0, 2).toLowerCase() : undefined;
    if (asked && LANGUAGES.includes(asked)) return asked;
    if (actor === "rider") {
      const row = await deps.db.selectFrom("riders").select("language").where("rider_id", "=", subjectId).executeTakeFirst();
      if (row?.language && LANGUAGES.includes(row.language)) return row.language;
    }
    return "sv";
  }

  /**
   * v0.18.30 (contract.json#smallFixes.addressLanguage, L20): address search speaks the language of the zone the bias
   * point is in (SE sv, FR fr, TN fr); without a bias point or outside every zone, the asked / saved language.
   */
  async function searchLanguage(request: FastifyRequest, actor: string, subjectId: string, bias: { lat: number; lng: number } | undefined): Promise<string> {
    if (bias) {
      const zone = await zoneAt(deps.db, bias);
      const row = zone ? await deps.db.selectFrom("zones").select("country").where("zone_id", "=", zone.zoneId).executeTakeFirst() : undefined;
      // v0.18.66 §87: the countries' languages come from one place (configDefaults.countries; SE sv, FR fr, TN fr).
      const lang = row ? countryLanguage(row.country) : undefined;
      if (lang) return lang;
    }
    return language(request, actor, subjectId);
  }

  const guarded = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof PlacesUnavailable) {
        app.log.warn({ err: error }, "address search unavailable");
        throw unavailable();
      }
      throw error;
    }
  };

  app.post(`${API_PREFIX}/locations/autocomplete`, async (request) => {
    // Riders and drivers (owner decision G3-D3: the driver's destination mode searches any address).
    const who = await authenticate(request, guard, ["rider", "driver"]);
    const body = (request.body ?? {}) as { query: string; latitude?: number; longitude?: number; limit?: number };
    check("AutocompleteRequest", body);
    const key = `${who.actor}:${who.subjectId}`;
    const session = sessions.get(key) ?? randomUUID();
    sessions.set(key, session);
    const bias = body.latitude !== undefined && body.longitude !== undefined ? { lat: body.latitude, lng: body.longitude } : undefined;
    // Suggestions come from the countries with an open zone (Sweden, and France since the Paris zone).
    const regions = (await deps.db.selectFrom("zones").select("country").distinct().where("open", "=", true).execute()).map((z) => z.country.toLowerCase());
    const lang = await searchLanguage(request, who.actor, who.subjectId, bias);
    const suggestions = await guarded(() =>
      deps.places.autocomplete({ query: body.query.trim(), ...(bias ? { bias } : {}), limit: Math.min(body.limit ?? 8, 8), language: lang, session, regions }),
    );
    return { suggestions };
  });

  app.post(`${API_PREFIX}/locations/geocode`, async (request) => {
    const who = await authenticate(request, guard, ["rider", "driver"]);
    const body = (request.body ?? {}) as { query: string; placeId?: string };
    check("GeocodeRequest", body);
    const lang = await language(request, who.actor, who.subjectId);
    const key = `${who.actor}:${who.subjectId}`;
    const session = sessions.get(key);
    // Resolving a picked suggestion ends the provider session.
    if (body.placeId) sessions.delete(key);
    return guarded(() => deps.places.geocode({ query: body.query.trim(), ...(body.placeId ? { placeId: body.placeId } : {}), language: lang, ...(session ? { session } : {}) }));
  });

  app.post(`${API_PREFIX}/locations/reverse-geocode`, async (request) => {
    const who = await authenticate(request, guard, ["rider", "driver"]);
    const body = (request.body ?? {}) as { latitude: number; longitude: number };
    check("ReverseGeocodeRequest", body);
    const lang = await language(request, who.actor, who.subjectId);
    const address = await guarded(() => deps.places.reverse({ lat: body.latitude, lng: body.longitude, language: lang }));
    return { address, latitude: body.latitude, longitude: body.longitude };
  });

  app.post(`${API_PREFIX}/routes`, async (request) => {
    const answer = await postRoutes(request);
    if (answer.points.length === 0 && wantsLegacyGeometry(request.headers["x-contract-version"])) {
      const body = (request.body ?? {}) as { from: LatLng; to: LatLng; via?: LatLng[] };
      return { ...answer, points: [body.from, ...(body.via ?? []), body.to] };
    }
    return answer;
  });

  async function postRoutes(request: FastifyRequest): Promise<{ points: LatLng[]; distanceMeters: number; durationSeconds: number; provider: string }> {
    const who = await authenticate(request, guard, ["rider", "driver"]);
    const body = (request.body ?? {}) as { from: LatLng; to: LatLng; via?: LatLng[] };
    check("RouteRequest", body);
    // v0.18.41 §66 (A14): through every stop, with the same router as POST /quotes; no road = straight through them.
    const waypoints = [body.from, ...(body.via ?? []), body.to];
    // route-eta-2026-12-01 (contract.json#routeEtaEverywhere.postRoutes; review): Google only with the zone's roadLines on,
    // at most POST_ROUTES_PER_HOUR calls per caller, cached per leg (3 decimals, ~100 m) for 30 min in a bounded cache.
    // Anything else: NO geometry (points []), provider estimate; the apps draw no line.
    const key = waypoints.map((p) => `${p.lat.toFixed(3)},${p.lng.toFixed(3)}`).join(";");
    const nowMs = (deps.clock?.() ?? new Date()).getTime();
    const hit = postRouteCache.get(key, nowMs);
    if (hit !== undefined) return { points: hit.points, distanceMeters: hit.distanceMeters, durationSeconds: hit.durationSeconds, provider: "google" };
    const estimate = async () => {
      const leg = await deps.router.route(waypoints);
      const road = leg.source !== "estimate" && leg.points !== undefined && leg.points.length > 2;
      return { points: road ? leg.points! : [], distanceMeters: leg.distanceMeters, durationSeconds: leg.durationSeconds, provider: road ? leg.source : "estimate" };
    };
    if (!deps.traffic) return estimate();
    const zone = await zoneAt(deps.db, body.from);
    if (zone === null || !(await liveTrafficSettings(deps.db, zone.zoneId)).roadLines.on) return estimate();
    const asker = `${who.actor}:${who.subjectId}`;
    const recent = (postRouteCalls.get(asker) ?? []).filter((t) => nowMs - t < 3_600_000);
    if (recent.length >= POST_ROUTES_PER_HOUR) return estimate();
    recent.push(nowMs);
    postRouteCalls.delete(asker);
    postRouteCalls.set(asker, recent);
    // Review round 2: a bounded map (the oldest callers go first).
    while (postRouteCalls.size > MAX_TRACKED_CALLERS) postRouteCalls.delete(postRouteCalls.keys().next().value!);
    // Review round 2: a rider/driver preview is counted on the PRICES share (like the quote it goes with), never on the
    // road-line share the live re-routes need.
    const leg = await deps.traffic.route(waypoints, { budget: { kind: "quote" } });
    if (leg.source !== "google" || leg.points === undefined || leg.points.length <= 2) return { points: [], distanceMeters: leg.distanceMeters, durationSeconds: leg.durationSeconds, provider: "estimate" };
    postRouteCache.put(key, { source: "google", points: leg.points, distanceMeters: leg.distanceMeters, durationSeconds: leg.durationSeconds }, nowMs);
    return { points: leg.points, distanceMeters: leg.distanceMeters, durationSeconds: leg.durationSeconds, provider: "google" };
  }

  app.get(`${API_PREFIX}/routes/driving/:coordinates`, async (request, reply) => {
    const who = await authenticate(request, guard, ["driver"]);
    const { coordinates } = request.params as { coordinates: string };
    const pairs = coordinates.split(";");
    const valid =
      pairs.length >= 2 &&
      pairs.length <= 10 &&
      pairs.every((pair) => {
        const [lng, lat] = pair.split(",").map(Number);
        return pair.split(",").length === 2 && Number.isFinite(lng) && Number.isFinite(lat) && Math.abs(lat!) <= 90 && Math.abs(lng!) <= 180;
      });
    if (!valid) throw badRequest("Send 2 to 10 points as lng,lat;lng,lat.", "invalid_coordinates");
    const query = request.query as Record<string, string>;
    if (query["geometries"] !== undefined && query["geometries"] !== "geojson") throw badRequest("Only geometries=geojson is supported.", "invalid_query");

    const now = Date.now();
    const recent = (navCalls.get(who.subjectId) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= NAV_PER_MINUTE) throw new ApiError("rate_limited", "Too many route requests.", { reason: "routes_too_many", retryAfterSeconds: Math.ceil((recent[0]! + 60_000 - now) / 1000) });
    recent.push(now);
    navCalls.delete(who.subjectId);
    navCalls.set(who.subjectId, recent);
    while (navCalls.size > MAX_TRACKED_CALLERS) navCalls.delete(navCalls.keys().next().value!);

    if (deps.osrmUrl === undefined) {
      // v0.18.163 (contract.json#liveTraffic.navigation; owner "no OpenStreetMap", "about 2 Google calls per trip"):
      // the driver's route line NEVER calls Google. On his active trip it is the stored Google route the ETA follows
      // (trips.eta_route, else the booked quote route to the drop-off); the ETA tick alone asks Google again, under the
      // off-route / late rule. No stored route (or no trip): the straight line through the asked points.
      const points = pairs.map((pair) => {
        const [lng, lat] = pair.split(",").map(Number);
        return { lat: lat!, lng: lng! };
      });
      // v0.18.171 (contract.json#googleRoadLines.navigation, replaces the text above): the stored Google route cut at
      // the car, or one Google call off it (maps/roadLines.ts); code stays Ok (owner Q1), `source` says which.
      const made = await driverRoadLineLeg(deps.db, who.subjectId, points, deps.clock?.() ?? new Date(), deps.traffic, roadLineCache, app.log);
      // contract.json#ownTurns (the turns, shape A): the answer above is made first; only when every condition holds
      // are its line and steps replaced by our own route server's (its distance and duration stay). routedBy says who
      // made the line, in every answer.
      const answer = deps.ownRoutes !== undefined ? await withOwnTurns(deps.db, deps.ownRoutes, made.leg, made.line) : { line: made.line, routedBy: routedByOf(made.line), legs: [] };
      const line = answer.line;
      // Review round 2: an older app build (X-Contract-Version below 0.18.194) still gets the asked points.
      const geometry = line.points.length === 0 && wantsLegacyGeometry(request.headers["x-contract-version"]) ? points : line.points;
      return reply.status(200).send({ code: "Ok", routes: [{ distance: line.distanceMeters, duration: line.durationSeconds, geometry: { type: "LineString", coordinates: geometry.map((p) => [p.lng, p.lat]) }, legs: answer.legs }], waypoints: [], source: line.source, routedBy: answer.routedBy });
    }
    const params = new URLSearchParams();
    for (const name of ["overview", "steps", "annotations", "alternatives"]) if (query[name] !== undefined) params.set(name, String(query[name]));
    params.set("geometries", "geojson");
    let response: Response;
    try {
      response = await fetch(`${deps.osrmUrl.replace(/\/$/, "")}/route/v1/driving/${coordinates}?${params}`, { signal: AbortSignal.timeout(5000) });
    } catch {
      throw new ApiError("unavailable", "Navigation routes are not available right now.", { reason: "routing_unavailable", retryAfterSeconds: 10 });
    }
    const data = (await response.json().catch(() => null)) as { code?: string } | null;
    if (data === null) throw new ApiError("unavailable", "Navigation routes are not available right now.", { reason: "routing_unavailable", retryAfterSeconds: 10 });
    if (data.code === "NoRoute") return reply.status(200).send({ code: "NoRoute", routes: [] });
    return reply.status(200).send(data);
  });
}

/**
 * v0.18.163 (contract.json#liveTraffic.navigation): the driver's active trip's stored Google route for the current leg
 * (to the pickup, or to the drop-off), or null. No network call.
 */
export async function storedDriverRoute(db: Db, driverId: string): Promise<{ distanceMeters: number; durationSeconds: number; points: LatLng[] } | null> {
  const trips = await db.selectFrom("trips").select(["status", "driver_id", "eta_route", "route_polyline", "distance_meters", "duration_seconds"]).where("driver_id", "=", driverId).where("status", "not in", [...TERMINAL] as TripStatus[]).orderBy("created_at", "desc").limit(3).execute();
  for (const trip of trips) {
    const target = etaTarget(trip);
    if (target === null) continue;
    const r = trip.eta_route as { target?: string; polyline?: string; meters?: number; seconds?: number } | null;
    if (r && r.target === target && typeof r.polyline === "string") {
      const points = decodePolyline(r.polyline);
      if (points.length >= 2) return { distanceMeters: Math.round(r.meters ?? 0), durationSeconds: Math.round(r.seconds ?? 0), points };
    }
    if (target === "dropoff" && trip.route_polyline) {
      const points = decodePolyline(trip.route_polyline);
      if (points.length >= 2) return { distanceMeters: trip.distance_meters ?? 0, durationSeconds: trip.duration_seconds ?? 0, points };
    }
  }
  return null;
}
