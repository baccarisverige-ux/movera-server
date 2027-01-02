import { sql } from "kysely";
import type { Executor, Trx } from "../db/db.js";
import { appendTripEvent, lockTrip, type TripRow } from "../db/tripLog.js";
import { cancelTimer } from "../jobs/timers.js";
import { TRIP_ETA } from "../trips/etaNow.js";
import { tripProjection } from "../trips/projection.js";
import { releaseDriver } from "../trips/ride/money.js";
import { keptForLater } from "./plan.js";
import type { ReservationState } from "./service.js";
import { settingsFor } from "./settings.js";
import { TIMER } from "./timerKinds.js";
import { NOT_HELD } from "./view.js";

/**
 * A booked ride with a driver is kept for later or it is his current trip, never both (view.ts NOT_HELD). The mark
 * (trips.reservation.held) is not the last word: an older version set it on current trips too. In doubt is a marked ride
 * whose ETA runs while its driver is on a trip and no other trip is his current one. The ETA alone proves nothing (a ride
 * handed back in its search and taken at once as a next ride is kept and still has one for a while): the ride's time
 * decides, by the rule of a change of time (plan.ts keptForLater).
 */
const DRIVING = sql`('accepted', 'driver_to_pickup', 'arrived', 'rider_onboard', 'in_trip', 'approaching_dropoff')`;
const HAS_CURRENT_TRIP = sql`EXISTS (SELECT 1 FROM trips WHERE trips.driver_id = d.driver_id AND trips.status IN ${DRIVING} AND ${NOT_HELD})`;
const IN_DOUBT = sql`mine.kind = 'scheduled' AND mine.status = 'accepted' AND mine.reservation->>'held' = 'true'
  AND EXISTS (SELECT 1 FROM timers e WHERE e.kind = 'trip_eta' AND e.ref_id = mine.trip_id)`;

/**
 * v0.18.35 job 4 L6 (contract.json#bookedTakeBack.newDriverState): the fields that belong to ONE driver. When a booked
 * ride loses its driver they are cleared, so the next driver gets his own "start now" and late-risk notices.
 */
export function withoutDriverState(state: ReservationState): ReservationState {
  const { leaveAt: _leaveAt, driveSeconds: _drive, leaveNotified: _notified, atRisk: _risk, notStarted: _notStarted, ...rest } = state;
  return rest;
}

/**
 * Settles a ride in doubt; the trip row is locked. His current trip loses the mark, and with it the timers of a kept ride.
 * A ride kept for later keeps both and is left as when the rider moves a current trip that far (service.ts rescheduleTrip):
 * no ETA, no road, nothing of the time before, a new version and one event. Its driver is not freed here. Returns what it turned out to be, null when there was no doubt.
 */
async function settle(trx: Trx, trip: TripRow, now: Date): Promise<"current" | "kept" | null> {
  const state = trip.kind === "scheduled" ? (trip.reservation as ReservationState | null) : null;
  if (trip.status !== "accepted" || state?.held !== true || !trip.scheduled_at) return null;
  const found = await sql`SELECT 1 FROM trips mine JOIN drivers d ON d.driver_id = mine.driver_id
    WHERE mine.trip_id = ${trip.trip_id} AND d.online_status = 'on_trip' AND ${IN_DOUBT} AND NOT ${HAS_CURRENT_TRIP}`.execute(trx);
  if (found.rows.length === 0) return null;
  const save = (set: Record<string, unknown>) => trx.updateTable("trips").set(set).where("trip_id", "=", trip.trip_id).execute();
  if (keptForLater(now, trip.scheduled_at, await settingsFor(trx, trip.zone_id))) {
    await save({ reservation: JSON.stringify({ ...withoutDriverState(state), held: true, listHeld: true }), eta: null, eta_route: null, heading_check: null, accept_pickup_meters: null, version: trip.version + 1, updated_at: now });
    const kept = await trx.selectFrom("trips").selectAll().where("trip_id", "=", trip.trip_id).executeTakeFirstOrThrow();
    await appendTripEvent(trx, { tripId: kept.trip_id, kind: "trip_projection", version: kept.version, occurredAt: now, projection: tripProjection(kept, "admin", { forEvent: true, sequence: Number(kept.sequence) + 1 }), reservations: true });
    await cancelTimer(trx, TRIP_ETA, trip.trip_id);
    return "kept";
  }
  await save({ reservation: JSON.stringify({ ...state, held: false }) });
  await clearDriverTimers(trx, trip.trip_id);
  return "current";
}

/** The ride as it is: his current trip, or kept for later with its driver free. The trip row is locked. */
export async function asItIs(trx: Trx, trip: TripRow, now: Date): Promise<TripRow> {
  const settled = await settle(trx, trip, now);
  if (settled === null) return trip;
  if (settled === "kept") await freeIfOnNoTrip(trx, trip.driver_id, now);
  return trx.selectFrom("trips").selectAll().where("trip_id", "=", trip.trip_id).executeTakeFirstOrThrow();
}

/** The timers of a ride its driver keeps for later. */
export async function clearDriverTimers(trx: Trx, tripId: string): Promise<void> {
  await trx.deleteFrom("timers").where("kind", "in", [TIMER.driverReminder, TIMER.goOnline, TIMER.offlineCheck, TIMER.leaveCheck]).where((eb) => eb.or([eb("ref_id", "=", tripId), eb("ref_id", "like", `${tripId}:%`)])).execute();
}

/** On a trip, but no trip is his: also none that is still in doubt. */
async function onNoTrip(ex: Executor, driverId: string): Promise<boolean> {
  const found = await sql`SELECT 1 FROM drivers d WHERE d.driver_id = ${driverId} AND d.online_status = 'on_trip' AND NOT ${HAS_CURRENT_TRIP}
    AND NOT EXISTS (SELECT 1 FROM trips mine WHERE mine.driver_id = d.driver_id AND ${IN_DOUBT})`.execute(ex);
  return found.rows.length > 0;
}

/**
 * Frees a driver who is on a trip that is not there, as at the end of a trip. One who is on a trip, or free, is not touched.
 * Freeing him may start a ride he has accepted (his next trip, a booked ride whose time has come), and every road locks a
 * trip before its driver. So those rides are locked first, and never waited for: when another road holds one of them he is
 * not freed now. That road ends with him free, or the next look frees him.
 */
export async function freeIfOnNoTrip(trx: Trx, driverId: string | null, now: Date): Promise<boolean> {
  if (driverId === null || !(await onNoTrip(trx, driverId))) return false;
  const accepted = trx.selectFrom("trips").select("trip_id").where("driver_id", "=", driverId).where("status", "=", "accepted").orderBy("trip_id");
  const locked = new Set((await accepted.forUpdate().skipLocked().execute()).map((t) => t.trip_id));
  // Asked again on his locked row: another copy may have freed him, and he may have a new trip.
  await trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", driverId).forNoKeyUpdate().executeTakeFirst();
  if (!(await onNoTrip(trx, driverId)) || (await accepted.execute()).some((t) => !locked.has(t.trip_id))) return false;
  await releaseDriver(trx, driverId, now);
  return true;
}

/** Settles his rides in doubt (trip rows only: his own row is not locked yet). freeIfOnNoTrip after it frees him when none is his current trip. */
export async function setCurrentTripRight(trx: Trx, driverId: string, now: Date): Promise<void> {
  const seen = new Set<string>();
  for (;;) {
    const found = await sql<{ trip_id: string }>`SELECT mine.trip_id FROM trips mine JOIN drivers d ON d.driver_id = mine.driver_id
      WHERE mine.driver_id = ${driverId} AND d.online_status = 'on_trip' AND ${IN_DOUBT} AND NOT ${HAS_CURRENT_TRIP} ORDER BY mine.scheduled_at, mine.trip_id LIMIT 1`.execute(trx);
    const tripId = found.rows[0]?.trip_id;
    if (tripId === undefined || seen.has(tripId)) return;
    seen.add(tripId);
    await settle(trx, await lockTrip(trx, tripId), now);
  }
}
