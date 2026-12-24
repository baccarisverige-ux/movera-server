import type { Executor, Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { refuseCashOverDebt } from "../riders/debt.js";
import { paymentMethodProblem } from "../trips/finish.js";
import { isCardMethod } from "./cardZone.js";
import { leaveCard, MOVE_TO_CAR_BEFORE_MS, tellDriver, UNDER_WAY } from "./reholdRefused.js";
import "./cardSchema.js";

/**
 * Owner 2026-12-24 22:50 UTC (row L-BOOKED-CARD-TO-CASH, money; contract 0.18.277 cardPayments.bookedToPayInCar): the rider
 * changes a ride booked for later from card, Apple Pay or Google Pay to pay in the car, until 2 hours before pickup and only
 * where the zone has pay in the car. The one exception to cardPayments.methodLocked. Same price, lines, discount and wallet
 * part (as decision 122, moveRefusedToCar); every hold goes to the release queue; the driver who holds the ride is told once.
 */
/** trip_card_holds.change_id of her own change: never "to_car:", which means the bank refused her card (cardRenewalOf). */
export const OWN_TO_CAR = "rider_to_car:";

/** TripProjection.payInCarUntil: the last moment of the change, or null when the ride stays locked. */
export async function payInCarUntilOf(ex: Executor, trip: TripRow, now: Date): Promise<Date | null> {
  if (trip.kind !== "scheduled" || !trip.scheduled_at || trip.ended_at !== null || !isCardMethod(trip.payment_method)) return null;
  if ((UNDER_WAY as readonly string[]).includes(trip.status)) return null;
  const until = new Date(trip.scheduled_at.getTime() - MOVE_TO_CAR_BEFORE_MS);
  if (until.getTime() <= now.getTime()) return null;
  return (await paymentMethodProblem(ex, trip.zone_id, "cash", ["cash"])) === null ? until : null;
}

/** In the switch's transaction (the trip locked, payInCarUntilOf not null). */
export async function changeToPayInCar(trx: Trx, trip: TripRow, now: Date): Promise<TripRow> {
  await refuseCashOverDebt(trx, { riderId: trip.rider_id, zoneId: trip.zone_id, currency: trip.currency });
  const changed = await leaveCard(trx, trip, OWN_TO_CAR, now);
  if (trip.driver_id) await tellDriver(trx, { trip_id: trip.trip_id, zone_id: trip.zone_id, driver_id: trip.driver_id }, now);
  return changed;
}
