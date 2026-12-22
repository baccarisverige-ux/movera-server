import type { Db, Executor, Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { ApiError } from "../http/errors.js";
import { readOwnTrip } from "../trips/commands.js";
import { claimOp, recordOp } from "./cardOps.js";
import { holdAmountOf, isCardMethod } from "./cardZone.js";
import { cardPays } from "./cardPays.js";
import { cancelHoldQuietly, cancelLogged, cardFlows, customerOf, declined, HOLD_LIFETIME_MS, holdPercentOf } from "./rideCard.js";
import { CardDeclined, chargeable, type CardIntent, type StoredIntent } from "./stripe.js";
import "./cardSchema.js";
import { recordCardFailure } from "./cardLimits.js";
import { tripWalletOffSessionAllowed } from "./walletAgreement.js";

/**
 * Owner rule 2026-12-14 (contract.json#cardPayments.routeChangeHold): on a card ride whose card is held, a stop or new
 * destination whose price is above what the holds cover gets an EXTRA hold at once, before the change is sent or
 * applied: holdAmountOf(new card price, zone %) minus what is already held, off-session on the trip's card. Refused =
 * 402 payment_declined; the bank asks for a check (3-D Secure) = 402 payment_action_required. Either way the change is
 * not made (the rider picks another card; a card ride is never switched to pay in the car, owner rule). At the end
 * settleTrip captures across the holds, unused ones released.
 * Fable 2 M10: the hold is placed by prepareExtraHold with NO transaction open and no row lock (key
 * ride_hold_extra:<trip>:<routeQuoteId>); PATCH's transaction then locks the trip and records it on the change
 * (extraHoldForChange). A prepared hold its transaction did not record is cancelled at once (dropUnusedExtraHold) and by
 * the orphan sweep.
 */
export type PreparedExtra = { intentId: string; amountMinor: number; holdEnd: Date };

/** The new price of a route change: its total and its fare lines (Movera's discount line stays on them). */
export type NewPrice = { total_minor: unknown; fare_lines: unknown };

/** The extra card hold a route change to a new price needs on top of what is held (0 when covered or not a held card ride). */
export async function neededExtra(ex: Executor, trip: TripRow, price: NewPrice, now: Date): Promise<number> {
  // Payment audit 6: a card ride with nothing held (Movera credit covered the price at booking) is held for the part above it.
  const bare = !trip.card_state && !trip.payment_intent_id && isCardMethod(trip.payment_method) && trip.payment_method_id !== null && cardFlows() !== null;
  if (!bare && (trip.card_state !== "held" || !trip.payment_intent_id)) return 0;
  const extras = await ex.selectFrom("trip_card_holds").select(["amount_minor", "hold_expires_at"]).where("trip_id", "=", trip.trip_id).where("status", "=", "held").execute();
  const mainLive = !bare && (trip.hold_expires_at === null || trip.hold_expires_at.getTime() > now.getTime());
  const cover = (mainLive ? Number(trip.hold_amount_minor ?? 0) : 0) + extras.filter((x) => x.hold_expires_at.getTime() > now.getTime()).reduce((sum, x) => sum + Number(x.amount_minor), 0);
  const newDue = cardPays({ fare_minor: price.total_minor, wallet_applied_minor: trip.wallet_applied_minor, fare_lines: price.fare_lines });
  if (newDue <= cover) return 0;
  // Payment audit 10: an extra hold under Stripe's smallest charge is not placed (it would be answered "declined").
  const extra = Math.max(0, holdAmountOf(newDue, await holdPercentOf(ex, trip.zone_id)) - cover);
  return chargeable(extra, trip.currency) ? extra : 0;
}

/**
 * The Stripe step of a route change's extra hold, with no transaction open. Null when no extra hold is needed.
 * Fable security M3 (contract.json#cardPayments.routeChangeHold): the rider is in the app, so a bank check (3-D Secure)
 * is NOT cancelled: 402 payment_action_required names the PaymentIntent; the app finishes the check in Stripe's sheet and
 * repeats PATCH with paymentIntentId, which is adopted only when it is this rider's, this trip's and this route quote's
 * held extra hold covering the amount (else 402 payment_declined). A check never finished is cancelled by the orphan sweep.
 */
export async function prepareExtraHold(db: Db, riderId: string, tripId: string, routeQuoteId: string, now: Date, paymentIntentId?: string): Promise<PreparedExtra | null> {
  const trip = await readOwnTrip(db, tripId, { actor: "rider", subjectId: riderId });
  const quote = await db.selectFrom("route_quotes").select(["total_minor", "fare_lines", "used_at"]).where("route_quote_id", "=", routeQuoteId).where("trip_id", "=", tripId).executeTakeFirst();
  if (!quote || quote.used_at !== null) return null; // the transaction gives the answer
  const amount = await neededExtra(db, trip, quote, now);
  if (amount <= 0) return null;
  const card = cardFlows();
  if (!card) throw new ApiError("unavailable", "Card payment is not available now.", { reason: "payments_unavailable" });
  if (!trip.payment_method_id) throw declined();
  const customerId = await customerOf(db, card, trip.rider_id, now);
  if (paymentIntentId) return adoptExtraHold(db, card, trip, routeQuoteId, amount, paymentIntentId, now);
  if (!(await tripWalletOffSessionAllowed(db, trip.trip_id))) throw declined(); // v0.18.226 P1 step 6 (walletAgreement.offSession)
  const key = `ride_hold_extra:${trip.trip_id}:${routeQuoteId}`;
  await claimOp(db, { key, kind: "hold_extra", ref: trip.trip_id, payload: { amountMinor: amount } }, now);
  let intent: CardIntent;
  try {
    intent = await card.hold({ amountMinor: amount, currency: trip.currency, customerId, paymentMethodId: trip.payment_method_id, metadata: { purpose: "ride_fare_extra", tripId: trip.trip_id, riderId: trip.rider_id, routeQuoteId, op: key }, idempotencyKey: key });
  } catch (e) {
    if (e instanceof CardDeclined) {
      // v0.18.226 (contract.json#cardPayments.cardTestingLimits): a refused extra hold is one refused card attempt.
      await recordCardFailure(db, trip.rider_id, "route_change", now);
      throw declined();
    }
    throw e;
  }
  if (intent.status === "requires_action") {
    // Fable security M3: kept open for the app to finish (never cancelled here); only the id is named, never the secret.
    throw new ApiError("conflict", "Your bank asks you to confirm this payment.", { reason: "payment_action_required", httpStatus: 402, details: [`paymentIntentId:${intent.id}`] });
  }
  if (intent.status !== "requires_capture") {
    await cancelLogged(card, intent.id);
    await recordCardFailure(db, trip.rider_id, "route_change", now);
    throw declined();
  }
  await recordOp(db, key, { id: intent.id, ok: true }, now);
  return { intentId: intent.id, amountMinor: amount, holdEnd: intent.captureBefore ?? new Date(now.getTime() + HOLD_LIFETIME_MS) };
}

/** The repeat after a finished bank check: the named hold must be exactly this change's (Fable security M3). */
async function adoptExtraHold(db: Db, card: NonNullable<ReturnType<typeof cardFlows>>, trip: TripRow, routeQuoteId: string, amount: number, paymentIntentId: string, now: Date): Promise<PreparedExtra> {
  // v0.18.226: every refused adoption is one refused card attempt (cardTestingLimits, source adopt).
  const refuse = async () => {
    await recordCardFailure(db, trip.rider_id, "adopt", now);
    return declined();
  };
  let held: StoredIntent;
  try {
    held = await card.retrieveIntent(paymentIntentId);
  } catch {
    throw await refuse();
  }
  const m = held.metadata;
  if (m["purpose"] !== "ride_fare_extra" || m["tripId"] !== trip.trip_id || m["riderId"] !== trip.rider_id || m["routeQuoteId"] !== routeQuoteId) throw await refuse();
  if (held.status !== "requires_capture" || held.amountMinor < amount || held.currency !== trip.currency) throw await refuse();
  // v0.18.226 walletBinding: the extra hold is on the ride's own payment method.
  if (held.paymentMethodId !== trip.payment_method_id) throw await refuse();
  if (await db.selectFrom("trip_card_holds").select("payment_intent_id").where("payment_intent_id", "=", held.id).executeTakeFirst()) throw await refuse();
  const key = `ride_hold_extra:${trip.trip_id}:${routeQuoteId}`;
  await recordOp(db, key, { id: held.id, ok: true }, now);
  return { intentId: held.id, amountMinor: held.amountMinor, holdEnd: held.captureBefore ?? new Date(now.getTime() + HOLD_LIFETIME_MS) };
}

/**
 * In PATCH's transaction (the trip locked): the extra hold this change needs is the prepared one. A change that needs
 * more than was prepared (the trip moved in between) is refused (version_mismatch: ask for a new price); one that needs
 * none leaves the prepared hold unrecorded (cancelled by dropUnusedExtraHold).
 */
export async function extraHoldForChange(trx: Trx, trip: TripRow, price: NewPrice, changeId: string, now: Date, prepared: PreparedExtra | null = null): Promise<string | null> {
  const amount = await neededExtra(trx, trip, price, now);
  if (amount <= 0) return null;
  if (!prepared || prepared.amountMinor < amount) throw new ApiError("version_mismatch", "The trip changed since this price. Ask for a new one.");
  // Fable 3b (b): two requests adopting the same hold: the second finds it taken = 402 payment_declined (never a 500).
  const taken = await trx
    .insertInto("trip_card_holds")
    .values({ payment_intent_id: prepared.intentId, trip_id: trip.trip_id, change_id: changeId, amount_minor: prepared.amountMinor, hold_expires_at: prepared.holdEnd, status: "held", created_at: now })
    .onConflict((oc) => oc.column("payment_intent_id").doNothing())
    .returning("payment_intent_id")
    .executeTakeFirst();
  if (!taken) throw declined();
  return prepared.intentId;
}

/** Cancels a prepared extra hold its transaction did not record (never throws). */
export async function dropUnusedExtraHold(db: Db, prepared: PreparedExtra | null): Promise<void> {
  if (!prepared) return;
  const row = await db.selectFrom("trip_card_holds").select("payment_intent_id").where("payment_intent_id", "=", prepared.intentId).executeTakeFirst();
  if (!row) await cancelHoldQuietly(prepared.intentId);
}

/** The change was refused, withdrawn or expired: its extra hold is released by the card job (no Stripe call here). */
export async function releaseExtraHold(trx: Trx, tripId: string, changeId: string): Promise<void> {
  await trx.updateTable("trip_card_holds").set({ status: "to_release" }).where("trip_id", "=", tripId).where("change_id", "=", changeId).where("status", "=", "held").execute();
}
