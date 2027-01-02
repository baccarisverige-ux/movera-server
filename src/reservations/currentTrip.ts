import { sql } from "kysely";
import type { Executor, Trx } from "../db/db.js";
import { lockTrip, type TripRow } from "../db/tripLog.js";
import { releaseDriver } from "../trips/ride/money.js";
import { TIMER } from "./timerKinds.js";
import { NOT_HELD } from "./view.js";

/**
 * A booked ride with a driver is kept for later or it is his current trip, never both (view.ts NOT_HELD). The mark
 * (trips.reservation.held) is not the last word: an older version set it on current trips too. What the ride is, is read
 * from the driver: he is on a trip, no other trip is his current one, and this ride's ETA runs (only a current trip has one).
 */
const DRIVING = sql`('accepted', 'driver_to_pickup', 'arrived', 'rider_onboard', 'in_trip', 'approaching_dropoff')`;
const HAS_CURRENT_TRIP = sql`EXISTS (SELECT 1 FROM trips WHERE trips.driver_id = d.driver_id AND trips.status IN ${DRIVING} AND ${NOT_HELD})`;
const MARKED_WRONGLY = sql`mine.kind = 'scheduled' AND mine.status = 'accepted' AND mine.reservation->>'held' = 'true'
  AND EXISTS (SELECT 1 FROM timers e WHERE e.kind = 'trip_eta' AND e.ref_id = mine.trip_id)`;

/** The ride as it is: a current trip marked as kept loses the mark, and with it the timers of a kept ride. The trip row is locked. */
export async function asItIs(trx: Trx, trip: TripRow): Promise<TripRow> {
  const state = trip.kind === "scheduled" ? (trip.reservation as { held?: boolean } | null) : null;
  if (trip.status !== "accepted" || state?.held !== true) return trip;
  const found = await sql`SELECT 1 FROM trips mine JOIN drivers d ON d.driver_id = mine.driver_id
    WHERE mine.trip_id = ${trip.trip_id} AND d.online_status = 'on_trip' AND ${MARKED_WRONGLY} AND NOT ${HAS_CURRENT_TRIP}`.execute(trx);
  if (found.rows.length === 0) return trip;
  const reservation = { ...state, held: false };
  await trx.updateTable("trips").set({ reservation: JSON.stringify(reservation) }).where("trip_id", "=", trip.trip_id).execute();
  await clearDriverTimers(trx, trip.trip_id);
  return { ...trip, reservation };
}

/** The timers of a ride its driver keeps for later. */
export async function clearDriverTimers(trx: Trx, tripId: string): Promise<void> {
  await trx.deleteFrom("timers").where("kind", "in", [TIMER.driverReminder, TIMER.goOnline, TIMER.offlineCheck, TIMER.leaveCheck]).where((eb) => eb.or([eb("ref_id", "=", tripId), eb("ref_id", "like", `${tripId}:%`)])).execute();
}

/** On a trip, but no trip is his: also none that is only marked wrongly. */
async function onNoTrip(ex: Executor, driverId: string): Promise<boolean> {
  const found = await sql`SELECT 1 FROM drivers d WHERE d.driver_id = ${driverId} AND d.online_status = 'on_trip' AND NOT ${HAS_CURRENT_TRIP}
    AND NOT EXISTS (SELECT 1 FROM trips mine WHERE mine.driver_id = d.driver_id AND ${MARKED_WRONGLY})`.execute(ex);
  return found.rows.length > 0;
}

/** Frees a driver who is on a trip that is not there, as at the end of a trip. One who is on a trip, or free, is not touched. */
export async function freeIfOnNoTrip(trx: Trx, driverId: string | null, now: Date): Promise<boolean> {
  if (driverId === null || !(await onNoTrip(trx, driverId))) return false;
  // Asked again on his locked row: another copy may have freed him, and he may have a new trip.
  await trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", driverId).forNoKeyUpdate().executeTakeFirst();
  if (!(await onNoTrip(trx, driverId))) return false;
  await releaseDriver(trx, driverId, now);
  return true;
}

/** His current trip that an older version marked as kept loses the mark (trip row first, before his own row is locked). */
export async function setCurrentTripRight(trx: Trx, driverId: string): Promise<void> {
  const found = await sql<{ trip_id: string }>`SELECT mine.trip_id FROM trips mine JOIN drivers d ON d.driver_id = mine.driver_id
    WHERE mine.driver_id = ${driverId} AND d.online_status = 'on_trip' AND ${MARKED_WRONGLY} AND NOT ${HAS_CURRENT_TRIP} ORDER BY mine.scheduled_at LIMIT 1`.execute(trx);
  const tripId = found.rows[0]?.trip_id;
  if (tripId !== undefined) await asItIs(trx, await lockTrip(trx, tripId));
}
