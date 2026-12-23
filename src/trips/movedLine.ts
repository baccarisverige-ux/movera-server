import type { Db } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { googleBudgetOpen, type GoogleCallBudget } from "../maps/googleBudget.js";
import { liveTrafficSettings } from "../maps/liveTraffic.js";
import type { LatLng, Router } from "../maps/routing.js";
import { releaseRouteCall, zoneCountry } from "./etaRoute.js";

/**
 * The booked line (trips.route_polyline: pickup through every stop to the drop-off) of a ride whose pickup is moved
 * (contract.json#pickupWaiting.pickupMove). The road is asked BEFORE the move is saved, with no transaction and no lock;
 * movePickup stores it only when the ride is still the version it was asked for. One reading per move.
 */
export type MovedLine = { version: number; polyline: string };

/** The lines of moved pickups use at most this part of the ride's Google calls; the driver's own roads need the rest. */
const LINE_SHARE = 0.5;

const at = (p: LatLng): LatLng => ({ lat: p.lat, lng: p.lng });

/** The new line, or null: then the ride keeps the line it has. The caller has checked that the move is allowed. */
export async function movedLine(db: Db, trip: TripRow, pickup: LatLng, now: Date, traffic: Router | undefined): Promise<MovedLine | null> {
  const old = trip.pickup as LatLng;
  // A ride without a road line (an estimate, a changed route) has nothing to correct.
  if (traffic === undefined || !trip.route_polyline || (old.lat === pickup.lat && old.lng === pickup.lng)) return null;
  const { on, roadLines } = await liveTrafficSettings(db, trip.zone_id);
  if (!on || !roadLines.on) return null;
  const country = await zoneCountry(db, trip.zone_id);
  const budget: GoogleCallBudget = { kind: "road_line", stage: "reroute", ...(country ? { country } : {}) };
  if (!(await googleBudgetOpen(db, budget, now))) return null;
  // Claimed before the call, as claimRouteCall does for the driver's roads (this ride may have no driver yet).
  const claimed = await db
    .updateTable("trips")
    .set((eb) => ({ google_route_calls: eb("google_route_calls", "+", 1) }))
    .where("trip_id", "=", trip.trip_id)
    .where("version", "=", trip.version)
    .where("google_route_calls", "<", Math.floor(roadLines.maxCallsPerTrip * LINE_SHARE))
    .executeTakeFirst();
  if (Number(claimed.numUpdatedRows) !== 1) return null;
  const stops = (Array.isArray(trip.stops) ? (trip.stops as LatLng[]) : []).map(at);
  const leg = await traffic.route([at(pickup), ...stops, at(trip.dropoff as LatLng)], { shape: false, budget }).catch(() => null);
  if (leg?.source === "google" && leg.polyline) return { version: trip.version, polyline: leg.polyline };
  await releaseRouteCall(db, trip.trip_id);
  return null;
}
