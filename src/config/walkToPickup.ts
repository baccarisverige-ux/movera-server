import { contract } from "../contract/contract.js";

/**
 * v0.18.257 (contract.json#walkToPickup, #topRatedRow; owner decision 180): two zone switches in the zone's rider
 * document (rider_app_config), set in the admin and published like shareTrip.
 *   walkToPickup { on, maxMeters }: the walking route on the pickup screen (GET /trips/{tripId}/pickup-walk), at most
 *     maxMeters (whole metres, 100-5000) in a straight line from the rider to the pickup. Defaults on, 2000.
 *   topRatedRow { on }: the top-rated drivers row in the rider app. Default on. No rating rule here (decision 152).
 * Checked here on PUT / publish, so the rule holds whatever contract copy the schema check reads. A document published
 * before v0.18.257 has neither: served with the defaults.
 */
const DEFAULTS = (contract as unknown as { configDefaults: { walkToPickupOn?: boolean; walkToPickupMaxMeters?: number; topRatedRowOn?: boolean } }).configDefaults;
export const DEFAULT_WALK_TO_PICKUP_ON: boolean = DEFAULTS.walkToPickupOn ?? true;
export const DEFAULT_WALK_TO_PICKUP_MAX_METERS: number = DEFAULTS.walkToPickupMaxMeters ?? 2000;
export const DEFAULT_TOP_RATED_ROW_ON: boolean = DEFAULTS.topRatedRowOn ?? true;
export const WALK_MAX_METERS_RANGE = { min: 100, max: 5000 } as const;

type Doc = Record<string, unknown>;
const isObject = (value: unknown): value is Doc => typeof value === "object" && value !== null && !Array.isArray(value);

/** Why a rider document's walkToPickup or topRatedRow is not valid (null = valid or absent). */
export function walkTopRatedProblem(document: unknown): string | null {
  if (!isObject(document)) return null;
  if ("walkToPickup" in document) {
    const walk = document["walkToPickup"];
    if (!isObject(walk)) return "walkToPickup must be an object { on, maxMeters }";
    for (const key of Object.keys(walk)) if (key !== "on" && key !== "maxMeters") return `walkToPickup.${key} is not a field`;
    if ("on" in walk && typeof walk["on"] !== "boolean") return "walkToPickup.on must be true or false";
    const max = walk["maxMeters"];
    if (max !== undefined && (typeof max !== "number" || !Number.isInteger(max) || max < WALK_MAX_METERS_RANGE.min || max > WALK_MAX_METERS_RANGE.max)) {
      return `walkToPickup.maxMeters must be a whole number from ${WALK_MAX_METERS_RANGE.min} to ${WALK_MAX_METERS_RANGE.max}`;
    }
  }
  if ("topRatedRow" in document) {
    const row = document["topRatedRow"];
    if (!isObject(row)) return "topRatedRow must be an object { on }";
    for (const key of Object.keys(row)) if (key !== "on") return `topRatedRow.${key} is not a field`;
    if ("on" in row && typeof row["on"] !== "boolean") return "topRatedRow.on must be true or false";
  }
  return null;
}

/** The zone's walk setting from its rider document (null / undefined: nothing published = the defaults). */
export function walkToPickupOf(document: Doc | null | undefined): { on: boolean; maxMeters: number } {
  const walk = isObject(document?.["walkToPickup"]) ? (document["walkToPickup"] as Doc) : {};
  const on = typeof walk["on"] === "boolean" ? walk["on"] : DEFAULT_WALK_TO_PICKUP_ON;
  const max = walk["maxMeters"];
  const maxMeters = typeof max === "number" && Number.isInteger(max) && max >= WALK_MAX_METERS_RANGE.min && max <= WALK_MAX_METERS_RANGE.max ? max : DEFAULT_WALK_TO_PICKUP_MAX_METERS;
  return { on, maxMeters };
}

export function topRatedRowOf(document: Doc | null | undefined): { on: boolean } {
  const row = isObject(document?.["topRatedRow"]) ? (document["topRatedRow"] as Doc) : {};
  return { on: typeof row["on"] === "boolean" ? row["on"] : DEFAULT_TOP_RATED_ROW_ON };
}

/** GET /rider/config: walkToPickup and topRatedRow are always there (the stored values, else the defaults). */
export function withWalkTopRated(document: Doc): Doc {
  return { ...document, walkToPickup: walkToPickupOf(document), topRatedRow: topRatedRowOf(document) };
}
