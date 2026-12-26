import type { TripRow } from "../../db/tripLog.js";
import { decodePolyline } from "../polyline.js";
import type { LatLng } from "../routing.js";

/**
 * contract.json#ownTurns.oneMaker (design point 8): one leg, one maker of the line, kept in trips.turn_line (0255).
 * The leg is the accept time, the driver, the target (pickup or drop-off) and its places (the target and the stops), so
 * a new driver, a moved pickup or a changed route is a new leg by itself. A leg on our line ("own") can only fall back
 * to Google's, once, for good; a leg that began on Google's stays there.
 */
export type TurnMaker = "own" | "google";
export type TurnLine = { leg: string; maker: TurnMaker; line: string | null };

type LegTrip = Pick<TripRow, "accepted_at" | "driver_id" | "pickup" | "dropoff" | "stops">;

export function legKey(trip: LegTrip, target: "pickup" | "dropoff"): string {
  const at = trip.accepted_at instanceof Date ? trip.accepted_at.toISOString() : String(trip.accepted_at ?? "");
  const place = (p: unknown) => {
    const q = p as { lat?: unknown; lng?: unknown } | null;
    return q && typeof q.lat === "number" && typeof q.lng === "number" ? `${q.lat},${q.lng}` : "-";
  };
  const places = target === "pickup" ? place(trip.pickup) : [...(Array.isArray(trip.stops) ? (trip.stops as unknown[]) : []).map(place), place(trip.dropoff)].join(";");
  return `${at}|${trip.driver_id ?? ""}|${target}|${places}`;
}

export const asTurnLine = (value: unknown): TurnLine | null => {
  const v = value as Partial<TurnLine> | null;
  return v && typeof v.leg === "string" && (v.maker === "own" || v.maker === "google") && (v.line === null || typeof v.line === "string") ? (v as TurnLine) : null;
};

/** The kept record of THIS leg, or null (none, or one of another leg). */
export function turnLineOf(trip: LegTrip & Pick<TripRow, "turn_line">, target: "pickup" | "dropoff"): TurnLine | null {
  const kept = asTurnLine(trip.turn_line);
  return kept !== null && kept.leg === legKey(trip, target) ? kept : null;
}

/** Our kept line of this leg while it is on our line, else null (then everything measures against Google's as before). */
export function ownLineOf(trip: LegTrip & Pick<TripRow, "turn_line">, target: "pickup" | "dropoff"): LatLng[] | null {
  const kept = turnLineOf(trip, target);
  if (kept === null || kept.maker !== "own" || kept.line === null) return null;
  const points = decodePolyline(kept.line);
  return points.length >= 2 ? points : null;
}
