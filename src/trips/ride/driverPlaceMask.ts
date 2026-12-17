/**
 * Step 2E (orchestrator ruling after the owner's "hide exact addresses in the driver's trip history"): the places of an
 * ENDED trip on GET /driver/trips and the driver's receipt — the same rule as driverTripDetails.places.mask.
 * Release 1 integration fix 3: ONE mask. maskedAddress / driverPlace are P1c's (src/trips/ride/tripDetails.ts, the
 * source); this file only applies them to every place of a trip-shaped object.
 */
import { driverPlace, maskedAddress } from "./tripDetails.js";

export { driverPlace, maskedAddress };

/** Every place of a trip-shaped object (pickup, dropoff, stops, routeChange.{pickup, dropoff, stops}) via driverPlace. */
export function maskTripPlaces<T extends Record<string, unknown>>(view: T): T {
  const out: Record<string, unknown> = { ...view };
  if ("pickup" in out) out["pickup"] = driverPlace(out["pickup"]);
  if ("dropoff" in out) out["dropoff"] = driverPlace(out["dropoff"]);
  if (Array.isArray(out["stops"])) out["stops"] = (out["stops"] as unknown[]).map(driverPlace);
  const change = out["routeChange"];
  if (change && typeof change === "object") out["routeChange"] = maskTripPlaces(change as Record<string, unknown>);
  return out as T;
}
