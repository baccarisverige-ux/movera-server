import { ApiError } from "../http/errors.js";

/**
 * map-cars-snap (docs/contract-notes/map-cars-snap.md; contract change queued in movera-contracts): the per-country
 * setting CountryRules.riderNearby.snapToRoads { enabled, dailyCallCap } on the country standard (country_rules,
 * standard-<CC>), read and saved through the existing GET / PUT /admin/config/country_rules. A leaf module, so
 * config/service.ts can import it.
 *  - enabled: the rider map's free cars are put on the nearest road (Google Roads nearestRoads). Default ON.
 *  - dailyCallCap: Google Roads calls of the country per Google day (America/Los_Angeles); over it the cars are shown
 *    blurred only, as before. 0 = no call at all.
 * A missing value, or one of the wrong type or outside its range, reads as the default (the setting never breaks the map).
 */
export type SnapToRoadsSetting = { enabled: boolean; dailyCallCap: number };
export const SNAP_TO_ROADS_DEFAULTS: SnapToRoadsSetting = { enabled: true, dailyCallCap: 3000 };
export const SNAP_DAILY_CALL_CAP_RANGE: readonly [number, number] = [0, 200_000];
const KEYS = ["enabled", "dailyCallCap"];

const capOk = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= SNAP_DAILY_CALL_CAP_RANGE[0] && value <= SNAP_DAILY_CALL_CAP_RANGE[1];
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** CountryRules.riderNearby.snapToRoads as stored; anything missing or wrong reads as the default. */
export function snapToRoadsOf(rules: unknown): SnapToRoadsSetting {
  const nearby = isObject(rules) ? rules["riderNearby"] : undefined;
  const raw = isObject(nearby) ? nearby["snapToRoads"] : undefined;
  const value = isObject(raw) ? raw : {};
  return {
    enabled: typeof value["enabled"] === "boolean" ? value["enabled"] : SNAP_TO_ROADS_DEFAULTS.enabled,
    dailyCallCap: capOk(value["dailyCallCap"]) ? value["dailyCallCap"] : SNAP_TO_ROADS_DEFAULTS.dailyCallCap,
  };
}

/** PUT country_rules: only the country standard carries it; enabled true / false, dailyCallCap in range, no other key. */
export function checkSnapToRoadsSetting(zoneKind: string, document: unknown): void {
  if (!isObject(document) || !("riderNearby" in document)) return;
  const bad = (message: string) => new ApiError("invalid_request", message, { reason: "invalid_document" });
  const nearby = document["riderNearby"];
  if (!isObject(nearby)) throw bad("riderNearby must be an object.");
  for (const key of Object.keys(nearby)) if (key !== "snapToRoads") throw bad(`riderNearby has no ${key.slice(0, 40)}.`);
  if (!("snapToRoads" in nearby)) return;
  if (zoneKind !== "standard") throw new ApiError("invalid_request", "Cars on roads is set per country, on the country standard.", { reason: "snap_to_roads_country_only" });
  const value = nearby["snapToRoads"];
  if (!isObject(value)) throw bad("riderNearby.snapToRoads must be an object.");
  for (const key of Object.keys(value)) if (!KEYS.includes(key)) throw bad(`riderNearby.snapToRoads has no ${key.slice(0, 40)}.`);
  if ("enabled" in value && typeof value["enabled"] !== "boolean") throw bad("riderNearby.snapToRoads.enabled must be true or false.");
  if ("dailyCallCap" in value && !capOk(value["dailyCallCap"])) {
    throw bad(`riderNearby.snapToRoads.dailyCallCap must be a whole number from ${SNAP_DAILY_CALL_CAP_RANGE[0]} to ${SNAP_DAILY_CALL_CAP_RANGE[1]}.`);
  }
}
