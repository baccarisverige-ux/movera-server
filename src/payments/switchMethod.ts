import type { Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { ApiError, badRequest } from "../http/errors.js";
import { expectVersion, lockOwnTrip, touchTrip } from "../trips/commands.js";
import { checkPaymentMethod } from "../trips/finish.js";
import { isCardMethod } from "./cardZone.js";
import { cardHoldAtBooking } from "./rideCard.js";
import "./cardSchema.js";

/**
 * Owner 2026-12-14 (contract.json#cardPayments.switchMethod): PATCH /trips/{tripId} { expectedVersion, paymentMethod,
 * paymentMethodId? } after booking and during the ride.
 *   - to card / apple_pay / google_pay (from cash, the wallet or another non-cash method): a hold of the current price
 *     + zone % on the new method first (off-session, key ride_switch:<trip>:<version>:<method>:<pm>, so a repeated
 *     request is the same hold). Refused = 402 payment_declined, 3-D Secure = 402 payment_action_required; the ride
 *     keeps its old method (this transaction rolls back; a hold left behind is cancelled by the orphan sweep). On
 *     success the trip's method, card and hold change; the old holds are released by the card job.
 *   - to cash: never from card / apple_pay / google_pay (400 payment_method_locked, routes.ts); from the wallet: allowed.
 * The same method and card again: nothing changes. An ended ride cannot switch (409 invalid_transition).
 */
export async function switchPaymentMethod(trx: Trx, riderId: string, tripId: string, body: { expectedVersion: number; paymentMethod: string; paymentMethodId?: string | undefined }, supported: readonly string[], now: Date): Promise<TripRow> {
  const trip = await lockOwnTrip(trx, tripId, { actor: "rider", subjectId: riderId });
  expectVersion(trip, body.expectedVersion, "rider");
  const wanted = body.paymentMethod;
  if (wanted === trip.payment_method && (body.paymentMethodId ?? null) === (trip.payment_method_id ?? null)) return trip;
  if (trip.ended_at !== null) throw new ApiError("invalid_transition", "This ride has ended.", { reason: "trip_ended" });
  if (wanted === "cash") {
    if (isCardMethod(trip.payment_method)) throw badRequest("A ride paid by card cannot switch to paying in the car.", "payment_method_locked");
    await checkPaymentMethod(trx, trip.zone_id, "cash", supported);
    return touchTrip(trx, trip, { payment_method: "cash", payment_method_id: null }, now);
  }
  if (!isCardMethod(wanted)) throw badRequest("This payment method cannot be used. Choose another one.", "payment_method_not_available");
  await checkPaymentMethod(trx, trip.zone_id, wanted, supported);
  const oldIntent = trip.card_state === "held" ? trip.payment_intent_id : null;
  const oldHold = Number(trip.hold_amount_minor ?? 0);
  const key = `ride_switch:${trip.trip_id}:${trip.version}:${wanted}:${body.paymentMethodId ?? ""}`;
  // The hold (cardHoldAtBooking: saved-card check, 402s, the unique hold per trip) sets the trip's intent and card.
  const held = await cardHoldAtBooking(trx, { tripId: trip.trip_id, riderId, zoneId: trip.zone_id, method: wanted, paymentMethodId: body.paymentMethodId ?? null, currency: trip.currency, amountMinor: Number(trip.fare_minor ?? 0) - Number(trip.wallet_applied_minor ?? 0), idempotencyKey: key }, now);
  if (held && oldIntent && oldIntent !== held) {
    // The old hold and any extra holds are released by the card job (trip_card_holds to_release).
    await trx.insertInto("trip_card_holds").values({ payment_intent_id: oldIntent, trip_id: trip.trip_id, change_id: `switch:${trip.version}`, amount_minor: Math.max(1, oldHold), hold_expires_at: trip.hold_expires_at ?? now, status: "to_release", created_at: now }).onConflict((oc) => oc.column("payment_intent_id").doNothing()).execute();
    await trx.updateTable("trip_card_holds").set({ status: "to_release" }).where("trip_id", "=", trip.trip_id).where("status", "=", "held").execute();
  }
  const fresh = await trx.selectFrom("trips").selectAll().where("trip_id", "=", trip.trip_id).executeTakeFirstOrThrow();
  return touchTrip(trx, fresh, { payment_method: wanted }, now);
}
