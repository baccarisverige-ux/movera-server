import type { Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { ApiError } from "../http/errors.js";
import { claimOp, recordOp } from "./cardOps.js";
import { holdAmountOf } from "./cardZone.js";
import { cancelLogged, cardFlows, customerOf, declined, HOLD_LIFETIME_MS, holdPercentOf } from "./rideCard.js";
import { CardDeclined, type CardIntent } from "./stripe.js";
import "./cardSchema.js";

/**
 * Owner rule 2026-12-14 (contract.json#cardPayments.routeChangeHold): on a card ride whose card is held, a stop or new
 * destination whose price is above what the holds cover gets an EXTRA hold at once, before the change is sent or
 * applied: holdAmountOf(new card price, zone %) minus what is already held, off-session on the trip's card, its own
 * card_ops key ride_hold_extra:<trip>:<change>. Refused = 402 payment_declined; the bank asks for a check (3-D Secure)
 * = 402 payment_action_required. Either way the change is not made (the rider picks another card, or pays that part
 * in the car). Made inside PATCH /trips (its 402 must undo the change, as the booking hold); a hold left by a rolled
 * back change is cancelled by the orphan sweep. At the end settleTrip captures across the holds, unused ones released.
 */
export async function extraHoldForChange(trx: Trx, trip: TripRow, newTotalMinor: number, changeId: string, now: Date, options: { payExtraInCar?: boolean } = {}): Promise<string | null> {
  if (trip.card_state !== "held" || !trip.payment_intent_id) return null;
  const extras = await trx.selectFrom("trip_card_holds").select(["amount_minor", "hold_expires_at"]).where("trip_id", "=", trip.trip_id).where("status", "=", "held").execute();
  const mainLive = trip.hold_expires_at === null || trip.hold_expires_at.getTime() > now.getTime();
  const cover = (mainLive ? Number(trip.hold_amount_minor ?? 0) : 0) + extras.filter((x) => x.hold_expires_at.getTime() > now.getTime()).reduce((sum, x) => sum + Number(x.amount_minor), 0);
  const newDue = Math.max(0, newTotalMinor - Number(trip.wallet_applied_minor ?? 0));
  if (newDue <= cover) return null;
  // Owner 2026-12-14 (cash split): the rider pays the part above the holds in the car. The holds' cover is recorded
  // once (a later split keeps it); the driver's cashToCollect is the final price minus it; never charged off-session.
  if (options.payExtraInCar) {
    if (trip.card_cash_cover_minor === null) await trx.updateTable("trips").set({ card_cash_cover_minor: cover }).where("trip_id", "=", trip.trip_id).execute();
    return null;
  }
  const amount = holdAmountOf(newDue, await holdPercentOf(trx, trip.zone_id)) - cover;
  if (amount <= 0) return null;
  const card = cardFlows();
  if (!card) throw new ApiError("unavailable", "Card payment is not available now.", { reason: "payments_unavailable" });
  if (!trip.payment_method_id) throw declined();
  const customerId = await customerOf(trx, card, trip.rider_id, now);
  const key = `ride_hold_extra:${trip.trip_id}:${changeId}`;
  await claimOp(trx, { key, kind: "hold_extra", ref: trip.trip_id }, now);
  let intent: CardIntent;
  try {
    intent = await card.hold({ amountMinor: amount, currency: trip.currency, customerId, paymentMethodId: trip.payment_method_id, metadata: { purpose: "ride_fare_extra", tripId: trip.trip_id, riderId: trip.rider_id, changeId, op: key }, idempotencyKey: key });
  } catch (e) {
    if (e instanceof CardDeclined) throw declined();
    throw e;
  }
  if (intent.status !== "requires_capture") {
    await cancelLogged(card, intent.id);
    if (intent.status === "requires_action") throw new ApiError("conflict", "Your bank asks you to confirm this payment. Choose another card or pay this part in the car.", { reason: "payment_action_required", httpStatus: 402 });
    throw declined();
  }
  await trx
    .insertInto("trip_card_holds")
    .values({ payment_intent_id: intent.id, trip_id: trip.trip_id, change_id: changeId, amount_minor: amount, hold_expires_at: intent.captureBefore ?? new Date(now.getTime() + HOLD_LIFETIME_MS), status: "held", created_at: now })
    .execute();
  // A split recorded before: the new hold covers more of the price by card.
  if (trip.card_cash_cover_minor !== null) await trx.updateTable("trips").set({ card_cash_cover_minor: Number(trip.card_cash_cover_minor) + amount }).where("trip_id", "=", trip.trip_id).execute();
  await recordOp(trx, key, { id: intent.id, ok: true }, now);
  return intent.id;
}

/** The change was refused, withdrawn or expired: its extra hold is released by the card job (no Stripe call here). */
export async function releaseExtraHold(trx: Trx, tripId: string, changeId: string): Promise<void> {
  await trx.updateTable("trip_card_holds").set({ status: "to_release" }).where("trip_id", "=", tripId).where("change_id", "=", changeId).where("status", "=", "held").execute();
}
