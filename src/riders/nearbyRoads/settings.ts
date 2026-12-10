import type { Executor } from "../../db/db.js";

/**
 * Map cars on roads (owner 2026-12-10; docs/contract-notes/map-cars-roads.md §4): the per-country settings,
 * CountryRules.mapCars of the country's standard country_rules document. The contract does not carry these keys yet,
 * so the defaults and ranges live here. A missing or out-of-range value reads as its default. Owner rules: Google is
 * built but OFF (engines ["osm"], caps 0) until the admin turns it on; junctions take the straightest road.
 */
export type RoadEngine = "osm" | "google";
export type MapCarsSettings = {
  enabled: boolean;
  engines: RoadEngine[];
  googleDailyCap: number;
  googleMonthlyCap: number;
  junctionMode: "straightest" | "seeded";
  snapMaxMeters: number;
  trailMeters: number;
  whenNoRoad: "hide" | "blur";
  standRadiusMeters: number;
  standAfterSeconds: number;
  sparseMinCars: number;
  sparseWalkMinMeters: number;
  sparseWalkMaxMeters: number;
  hideStandingAfterMinutes: number;
  delayMaxSeconds: number;
  midnightGapMinMinutes: number;
  midnightGapMaxMinutes: number;
  perSessionPerMinute: number;
  perAddressPerMinute: number;
  cellsPerMinute: number;
  cellsPerHour: number;
  newAccountCellsPerMinute: number;
  newAccountCellsPerHour: number;
  newAccountHours: number;
};

export const MAP_CARS_DEFAULTS: MapCarsSettings = {
  enabled: true,
  engines: ["osm"],
  googleDailyCap: 0,
  googleMonthlyCap: 0,
  junctionMode: "straightest",
  snapMaxMeters: 40,
  trailMeters: 120,
  whenNoRoad: "hide",
  standRadiusMeters: 25,
  standAfterSeconds: 90,
  sparseMinCars: 3,
  sparseWalkMinMeters: 200,
  sparseWalkMaxMeters: 400,
  hideStandingAfterMinutes: 30,
  delayMaxSeconds: 20,
  midnightGapMinMinutes: 5,
  midnightGapMaxMinutes: 20,
  perSessionPerMinute: 20,
  perAddressPerMinute: 120,
  cellsPerMinute: 6,
  cellsPerHour: 40,
  newAccountCellsPerMinute: 3,
  newAccountCellsPerHour: 15,
  newAccountHours: 24,
};

type NumberKey = { [K in keyof MapCarsSettings]: MapCarsSettings[K] extends number ? K : never }[keyof MapCarsSettings];
export const MAP_CARS_RANGES: Record<NumberKey, [number, number]> = {
  googleDailyCap: [0, 10_000],
  googleMonthlyCap: [0, 100_000],
  snapMaxMeters: [20, 80],
  trailMeters: [0, 300],
  standRadiusMeters: [10, 30],
  standAfterSeconds: [30, 600],
  sparseMinCars: [0, 20],
  sparseWalkMinMeters: [100, 1000],
  sparseWalkMaxMeters: [100, 1000],
  hideStandingAfterMinutes: [0, 1440],
  delayMaxSeconds: [0, 60],
  midnightGapMinMinutes: [0, 120],
  midnightGapMaxMinutes: [0, 120],
  perSessionPerMinute: [0, 600],
  perAddressPerMinute: [0, 6000],
  cellsPerMinute: [0, 600],
  cellsPerHour: [0, 6000],
  newAccountCellsPerMinute: [0, 600],
  newAccountCellsPerHour: [0, 6000],
  newAccountHours: [0, 720],
};
const CHOICES = { junctionMode: ["straightest", "seeded"], whenNoRoad: ["hide", "blur"] } as const;
const ENGINES: readonly string[] = ["osm", "google"];
const KEYS = Object.keys(MAP_CARS_DEFAULTS);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** OpenStreetMap is the main engine: when both are listed it comes first (Google is only ever the fallback). */
const validEngines = (v: unknown): v is RoadEngine[] => Array.isArray(v) && v.every((e) => typeof e === "string" && ENGINES.includes(e)) && new Set(v).size === v.length && !(v.length === 2 && v[0] !== "osm");

/** Why a mapCars object is not valid (null = valid). Every field is optional. */
export function mapCarsValueProblem(value: unknown): string | null {
  if (!isObject(value)) return "mapCars must be an object";
  for (const key of Object.keys(value)) if (!KEYS.includes(key)) return `mapCars.${key} is not a field`;
  if ("enabled" in value && typeof value["enabled"] !== "boolean") return "mapCars.enabled must be true or false";
  if ("engines" in value && !validEngines(value["engines"])) return 'mapCars.engines must be [], ["osm"], ["google"] or ["osm", "google"]';
  for (const [key, allowed] of Object.entries(CHOICES)) if (key in value && !(allowed as readonly unknown[]).includes(value[key])) return `mapCars.${key} must be one of ${allowed.join(", ")}`;
  for (const [key, [lo, hi]] of Object.entries(MAP_CARS_RANGES)) {
    const v = value[key];
    if (v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v < lo || v > hi)) return `mapCars.${key} must be a whole number from ${lo} to ${hi}`;
  }
  const merged = { ...MAP_CARS_DEFAULTS, ...value } as MapCarsSettings;
  if (merged.sparseWalkMaxMeters <= merged.sparseWalkMinMeters) return "mapCars.sparseWalkMaxMeters must be greater than sparseWalkMinMeters";
  if (merged.midnightGapMaxMinutes < merged.midnightGapMinMinutes) return "mapCars.midnightGapMaxMinutes must not be less than midnightGapMinMinutes";
  return null;
}

/** PUT / publish of country_rules: the document's mapCars, when it has one. */
export function mapCarsProblem(document: unknown): string | null {
  return isObject(document) && "mapCars" in document ? mapCarsValueProblem(document["mapCars"]) : null;
}

/** The settings of a country_rules document, read defensively: anything missing or wrong is its default. */
export function mapCarsOf(rules: unknown): MapCarsSettings {
  const raw = isObject(rules) && isObject(rules["mapCars"]) ? rules["mapCars"] : {};
  const out: MapCarsSettings = { ...MAP_CARS_DEFAULTS, engines: [...MAP_CARS_DEFAULTS.engines] };
  if (typeof raw["enabled"] === "boolean") out.enabled = raw["enabled"];
  if (validEngines(raw["engines"])) out.engines = [...raw["engines"]];
  if (raw["junctionMode"] === "straightest" || raw["junctionMode"] === "seeded") out.junctionMode = raw["junctionMode"];
  if (raw["whenNoRoad"] === "hide" || raw["whenNoRoad"] === "blur") out.whenNoRoad = raw["whenNoRoad"];
  for (const [key, [lo, hi]] of Object.entries(MAP_CARS_RANGES) as [NumberKey, [number, number]][]) {
    const v = raw[key];
    if (typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi) out[key] = v;
  }
  if (out.sparseWalkMaxMeters <= out.sparseWalkMinMeters) [out.sparseWalkMinMeters, out.sparseWalkMaxMeters] = [MAP_CARS_DEFAULTS.sparseWalkMinMeters, MAP_CARS_DEFAULTS.sparseWalkMaxMeters];
  if (out.midnightGapMaxMinutes < out.midnightGapMinMinutes) [out.midnightGapMinMinutes, out.midnightGapMaxMinutes] = [MAP_CARS_DEFAULTS.midnightGapMinMinutes, MAP_CARS_DEFAULTS.midnightGapMaxMinutes];
  return out;
}

/**
 * The live settings per country, kept in memory for `ttlMs` (the route asks on every call; the document changes a
 * few times a year). `forget()` after a publish made on this copy.
 */
export class MapCarsSettingsCache {
  private readonly byCountry = new Map<string, { until: number; value: Promise<MapCarsSettings> }>();
  private readonly countryOfZone = new Map<string, string>();
  constructor(readonly ttlMs = 15_000) {}

  for(ex: Executor, country: string | null, now: Date): Promise<MapCarsSettings> {
    if (country === null) return Promise.resolve(mapCarsOf(null));
    const at = now.getTime();
    const kept = this.byCountry.get(country);
    if (kept !== undefined && kept.until > at) return kept.value;
    const value = ex
      .selectFrom("config_live")
      .select("document")
      .where("doc", "=", "country_rules")
      .where("zone_id", "=", `standard-${country}`)
      .executeTakeFirst()
      .then((row) => mapCarsOf(row?.document));
    const entry = { until: at + this.ttlMs, value };
    this.byCountry.set(country, entry);
    value.catch(() => {
      if (this.byCountry.get(country) === entry) this.byCountry.delete(country);
    });
    return value;
  }

  /** A zone's country (zones never change country; kept for the life of the process). */
  async country(ex: Executor, zoneId: string): Promise<string | null> {
    const kept = this.countryOfZone.get(zoneId);
    if (kept !== undefined) return kept;
    const row = await ex.selectFrom("zones").select("country").where("zone_id", "=", zoneId).executeTakeFirst();
    if (row === undefined) return null;
    this.countryOfZone.set(zoneId, row.country);
    return row.country;
  }

  forget(): void {
    this.byCountry.clear();
  }
}
