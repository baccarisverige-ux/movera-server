import type { Executor } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { TERMINAL } from "../rules/transitions.js";
import { normaliseGuestName } from "./guestName.js";

type Place = { lat: number; lng: number };
export const samePlace = (a: Place, b: Place) => Math.abs(a.lat - b.lat) < 1e-7 && Math.abs(a.lng - b.lng) < 1e-7;

/** A later ride sent again within this time is the one already booked. */
export const SAME_BOOKED_MS = 2 * 60 * 1000;

/** The rider was told "you already booked this ride" and wants one more car. */
export const wantsAnotherCar = (request: unknown): boolean => (request as { anotherCar?: unknown } | null)?.anotherCar === true;

/**
 * The later ride this rider has already booked with these very words: the app lost the answer and asks again, with a
 * new price and a new key. Same pickup time, pickup, drop-off, stops, car type and guest name, booked in the last
 * SAME_BOOKED_MS and still open. The way to pay is not compared. Undefined = a new ride.
 */
export async function sameBookedRide(
  ex: Executor,
  riderId: string,
  scheduledAt: Date | null,
  asked: { kind?: unknown; categoryId?: unknown; pickup?: Place; dropoff?: Place; stops?: Place[]; guestName?: unknown },
  now: Date,
): Promise<TripRow | undefined> {
  const { pickup, dropoff, stops = [] } = asked;
  if (asked.kind !== "scheduled" || scheduledAt === null || !pickup || !dropoff || !Array.isArray(stops)) return undefined;
  const guest = normaliseGuestName(asked.guestName);
  if (!guest.ok) return undefined;
  const rows = await ex
    .selectFrom("trips")
    .selectAll()
    .where("rider_id", "=", riderId)
    .where("kind", "=", "scheduled")
    .where("scheduled_at", "=", scheduledAt)
    .where("category_id", "=", String(asked.categoryId))
    .where("created_at", ">=", new Date(now.getTime() - SAME_BOOKED_MS))
    .where("status", "not in", [...TERMINAL])
    .orderBy("created_at")
    .orderBy("trip_id")
    .execute();
  return rows.find((trip) => {
    const booked = (trip.stops as Place[] | null) ?? [];
    return (
      (trip.guest_name ?? null) === (guest.value ?? null) &&
      samePlace((trip.booked_pickup ?? trip.pickup) as Place, pickup) &&
      samePlace(trip.dropoff as Place, dropoff) &&
      booked.length === stops.length &&
      booked.every((stop, i) => samePlace(stop, stops[i]!))
    );
  });
}
