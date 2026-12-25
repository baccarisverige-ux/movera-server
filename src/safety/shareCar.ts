import { createHmac } from "node:crypto";
import { contract } from "../contract/contract.js";
import type { Executor } from "../db/db.js";
import { haversineKm, type LatLng } from "../maps/routing.js";

/**
 * The shared trip page (contract.json#shareTrip.ridePage.car; owner 2026-12-26 "Say this is not exact location"): where
 * the car is SHOWN. Never where it is: a spot it passed on this ride, a fixed distance behind it. The car's own place
 * never leaves the server on any shared link (page, Maps button, map frame, JSON: all use this spot).
 */
const CAR = (contract as unknown as { shareTrip: { ridePage: { car: { minMeters: number; maxMeters: number } } } }).shareTrip.ridePage.car;
/** Room inside the limits for the 5-decimal rounding (about 1 m). */
const EDGE_METERS = 2;
/** Newest trace rows looked at; a car that stands still adds none, so this is many kilometres. */
const TRACE_ROWS = 1000;
const MAX_ACCURACY_M = 50;

/** How far behind this trip's car is shown: the same for every link and read, unknowable without the links' key. */
export function hiddenMeters(key: Buffer, tripId: string): number {
  const part = createHmac("sha256", key).update(`movera-trip-share-spot-v1:${tripId}`).digest().readUInt32BE(0) / 2 ** 32;
  return CAR.minMeters + EDGE_METERS + part * (CAR.maxMeters - CAR.minMeters - 2 * EDGE_METERS);
}

const usable = (p: LatLng): boolean => Number.isFinite(p.lat) && Number.isFinite(p.lng);

/**
 * Walks back along the trace (newest first) until the straight distance to the car is `meters`, and gives that spot.
 * Null when the ride has no spot that far away yet, or a number is broken: then no car is shown.
 */
export function spotBehind(trace: readonly LatLng[], car: LatLng, meters: number): LatLng | null {
  if (!usable(car)) return null;
  let near: LatLng = car;
  for (const far of trace) {
    if (!usable(far)) return null;
    if (haversineKm(far, car) * 1000 < meters) {
      near = far;
      continue;
    }
    // Between the last spot inside the distance and the first one outside it.
    let [inside, outside] = [0, 1];
    const at = (t: number): LatLng => ({ lat: near.lat + (far.lat - near.lat) * t, lng: near.lng + (far.lng - near.lng) * t });
    for (let i = 0; i < 30; i++) {
      const middle = (inside + outside) / 2;
      if (haversineKm(at(middle), car) * 1000 < meters) inside = middle;
      else outside = middle;
    }
    return at(outside);
  }
  return null;
}

/**
 * The shown spot for the trip's car at `car` (its last fix, measured at `fixAt`). Only the ride with the rider in the car
 * counts: the trace starts at the last fix before boarding (the car at the pickup), so where it came from never shows.
 */
export async function shownSpot(ex: Executor, key: Buffer, trip: { trip_id: string; boarded_at: Date | null }, car: LatLng, fixAt: Date): Promise<LatLng | null> {
  if (trip.boarded_at === null) return null;
  const trace = () => ex.selectFrom("trip_locations").where("trip_id", "=", trip.trip_id).where("accuracy", "<=", MAX_ACCURACY_M);
  const start = await trace().select("measured_at").where("measured_at", "<=", trip.boarded_at).orderBy("measured_at", "desc").limit(1).executeTakeFirst();
  const rows = await trace().select(["lat", "lng"]).where("measured_at", ">=", start?.measured_at ?? trip.boarded_at).where("measured_at", "<=", fixAt).orderBy("measured_at", "desc").limit(TRACE_ROWS).execute();
  return spotBehind(rows, car, hiddenMeters(key, trip.trip_id));
}
