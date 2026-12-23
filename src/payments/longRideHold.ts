import type { Db } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { ApiError } from "../http/errors.js";
import { readOwnTrip } from "../trips/commands.js";
import { declineLongRide, openQuestion, type LongRideAnswerBody } from "../trips/longRide.js";
import { recordCardFailure } from "./cardLimits.js";
import { claimOp, recordOp } from "./cardOps.js";
import { neededExtra, type PreparedExtra } from "./extraHold.js";
import { cancelLogged, cardFlows, customerOf, declined, HOLD_LIFETIME_MS } from "./rideCard.js";
import { CardDeclined, type CardIntent, type StripeCardApi } from "./stripe.js";
import { tripWalletOffSessionAllowed } from "./walletAgreement.js";

/** A hold that was made and then given back (the answer lost the race, a restart) gets a new Stripe key, this many times. */
const HOLD_TRIES = 5;

/**
 * v0.18.236 (contract.json#longRide.payment.card): Accept on a card ride first holds the part of the higher limit that the
 * ride's holds do not cover. Placed with NO transaction open; answerLongRide records it under the ride's lock, and a hold
 * it did not record is cancelled (dropUnusedExtraHold, then the orphan sweep). The bank says no, or asks for a check:
 * the hold is released, the question is declined for good, the agreed price stays, 402 payment_declined.
 * An outage at Stripe changes nothing: the question stays open and she can tap again.
 */
export async function prepareLongRideHold(db: Db, riderId: string, tripId: string, body: LongRideAnswerBody, now: Date): Promise<PreparedExtra | null> {
  if (body.answer !== "accept") return null;
  const trip = await readOwnTrip(db, tripId, { actor: "rider", subjectId: riderId });
  const open = openQuestion(trip, body.askId);
  if (open === null) return null; // the transaction gives the answer
  const amount = await neededExtra(db, { ...trip, long_ride: { ...open, state: "accepted" } }, { total_minor: trip.fare_minor, fare_lines: trip.fare_lines }, now);
  if (amount <= 0) return null;
  const card = cardFlows();
  if (!card) throw new ApiError("unavailable", "Card payment is not available now.", { reason: "payments_unavailable" });
  const refuse = async () => {
    await db.transaction().execute((trx) => declineLongRide(trx, tripId, body.askId, now));
    return declined();
  };
  if (!trip.payment_method_id || !(await tripWalletOffSessionAllowed(db, tripId))) throw await refuse();
  const intent = await place(db, card, trip, body.askId, amount, now);
  if (intent === "declined") {
    // One refused card attempt (cardPayments.cardTestingLimits), as a refused hold of a route change.
    await recordCardFailure(db, riderId, "route_change", now);
    throw await refuse();
  }
  return { intentId: intent.id, amountMinor: amount, holdEnd: intent.captureBefore ?? new Date(now.getTime() + HOLD_LIFETIME_MS) };
}

async function place(db: Db, card: StripeCardApi, trip: TripRow, askId: string, amount: number, now: Date): Promise<{ id: string; captureBefore?: Date | undefined } | "declined"> {
  const customerId = await customerOf(db, card, trip.rider_id, now);
  for (let n = 0; n < HOLD_TRIES; n++) {
    const key = `ride_hold_extra:${trip.trip_id}:${askId}:${amount}${n > 0 ? `:${n}` : ""}`;
    const op = await claimOp(db, { key, kind: "hold_extra", ref: trip.trip_id, payload: { amountMinor: amount } }, now);
    if (op.status === "declined") {
      if (op.result["orphanCancelled"] !== undefined || op.result["released"] === true) continue;
      return "declined";
    }
    let intent: CardIntent;
    try {
      intent = await card.hold({ amountMinor: amount, currency: trip.currency, customerId, paymentMethodId: trip.payment_method_id!, metadata: { purpose: "ride_fare_extra", tripId: trip.trip_id, riderId: trip.rider_id, longRide: askId, op: key }, idempotencyKey: key });
    } catch (e) {
      if (!(e instanceof CardDeclined)) throw e;
      await recordOp(db, key, null, now);
      return "declined";
    }
    // Stripe repeats its first answer on a key: a hold of an earlier try may have been given back since.
    const live = op.createdAt.getTime() === now.getTime() ? intent.status : (await card.retrieveIntent(intent.id)).status;
    if (live === "canceled") {
      await db.updateTable("card_ops").set({ status: "declined", result: JSON.stringify({ released: true }), done_at: now }).where("op_key", "=", key).execute();
      continue;
    }
    if (live !== "requires_capture") {
      await cancelLogged(card, intent.id);
      await recordOp(db, key, null, now);
      return "declined";
    }
    await recordOp(db, key, { id: intent.id, ok: true }, now);
    return intent;
  }
  throw new ApiError("unavailable", "Card payment is not available now.", { reason: "payments_unavailable" });
}
