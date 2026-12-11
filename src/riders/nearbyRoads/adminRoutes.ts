import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { adminCoversZone, authenticateAdmin, type Principal } from "../../auth/guard.js";
import { rewriteLive, standardKey } from "../../config/service.js";
import type { Db } from "../../db/db.js";
import { ApiError, badRequest } from "../../http/errors.js";
import { runIdempotent } from "../../http/idempotency.js";
import { API_PREFIX } from "../../http/prefix.js";
import type { NearbyRoads } from "./engine.js";
import { MAP_CARS_DEFAULTS, MAP_CARS_RANGES, mapCarsOf, mapCarsValueProblem } from "./settings.js";

/**
 * Map cars on roads (docs/contract-notes/map-cars-roads.md §5): the admin's API for the per-country settings, server
 * side only (the admin UI is a separate job).
 *  - GET /admin/maps/cars-on-roads?country=SE (settings.read): the country's settings with defaults and ranges, the
 *    road files this copy loaded, how the cars of the last hour were placed, the Google fallback's counters and
 *    estimated cost, and the accounts that went over the sweep budget. Counts and ids only; never a position.
 *  - PUT /admin/maps/cars-on-roads?country=SE (settings.publish, the country in the admin's scope): saves the given
 *    fields as CountryRules.mapCars of the country's live standard rules (a new version with history; audited by the
 *    config history). 400 invalid_map_cars; 409 when the country has no published rules yet.
 * The counters are this server copy's own (memory only).
 */
export type MapCarsAdminDeps = { db: Db; jwtSecret: string; clock?: () => Date; nearbyRoads: NearbyRoads };

const Query = z.object({ country: z.string().regex(/^[A-Z]{2}$/) });

const keyOf = (request: FastifyRequest) => {
  const value = request.headers["idempotency-key"];
  return Array.isArray(value) ? value[0] : value;
};

export async function mapCarsAdminRoutes(app: FastifyInstance, deps: MapCarsAdminDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const roads = deps.nearbyRoads;

  /** The country must exist, and the admin must cover at least one of its zones. */
  async function countryOf(request: FastifyRequest, who: Principal): Promise<string> {
    const parsed = Query.safeParse(request.query ?? {});
    if (!parsed.success) throw badRequest("Send ?country= as a two-letter country code.", "invalid_country");
    const zones = await deps.db.selectFrom("zones").select("zone_id").where("country", "=", parsed.data.country).execute();
    if (zones.length === 0) throw new ApiError("not_found", "No zone in this country.", { reason: "country_not_found" });
    if (!zones.some((z) => adminCoversZone(who, z.zone_id))) throw new ApiError("forbidden", "This country is outside your zones.", { reason: "zone_scope" });
    return parsed.data.country;
  }

  async function view(country: string) {
    const at = now();
    const row = await deps.db.selectFrom("config_live").select("document").where("doc", "=", "country_rules").where("zone_id", "=", standardKey(country)).executeTakeFirst();
    const settings = mapCarsOf(row?.document);
    const use = roads.google.usage(country, at);
    return {
      country,
      settings,
      defaults: MAP_CARS_DEFAULTS,
      ranges: MAP_CARS_RANGES,
      roads: {
        on: !roads.roads.empty,
        attribution: roads.load.attribution,
        files: roads.load.loaded.filter((f) => f.country === country).map((f) => ({ file: f.file, zones: f.zones, sourceDate: f.sourceDate, nodes: f.nodes, segments: f.segments, bytes: f.bytes })),
        problems: roads.load.problems,
      },
      google: { keySet: roads.google.keySet, on: settings.engines.includes("google") && settings.googleDailyCap > 0 && settings.googleMonthlyCap > 0, dailyCap: settings.googleDailyCap, monthlyCap: settings.googleMonthlyCap, ...use },
      placedLastHour: roads.placedLastHour(at),
      sweepFlags: roads.limits.flags(),
    };
  }

  app.get(`${API_PREFIX}/admin/maps/cars-on-roads`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.read");
    return view(await countryOf(request, who));
  });

  app.put(`${API_PREFIX}/admin/maps/cars-on-roads`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.publish");
    const country = await countryOf(request, who);
    const body = request.body ?? {};
    const problem = mapCarsValueProblem(body);
    if (problem !== null) throw badRequest(`The settings are not valid: ${problem}.`, "invalid_map_cars");
    const result = await runIdempotent(deps.db, { actor: who.actor, subjectId: who.subjectId, key: keyOf(request), method: request.method, route: request.url.split("?")[0]!, body }, async (trx) => {
      const version = await rewriteLive(trx, "country_rules", standardKey(country), (document) => ({ ...document, mapCars: body }), "Map cars on roads settings", who.subjectId, now());
      if (version === null) throw new ApiError("conflict", "Publish this country's rules first.", { reason: "country_rules_not_published" });
      return { status: 200, body: null };
    });
    roads.settings.forget();
    void result;
    return view(country);
  });
}
