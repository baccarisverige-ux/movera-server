import type { Db, Executor, Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { ApiError } from "../http/errors.js";
import { sql } from "kysely";
import { z } from "zod";
import { readOwnTrip } from "../trips/commands.js";
import { claimOp, recordOp } from "./cardOps.js";
import { holdAmountOf, isCardMethod } from "./cardZone.js";
import { cardPays } from "./cardPays.js";
import { cancelHoldQuietly, cancelLogged, cardFlows, customerOf, declined, HOLD_LIFETIME_MS, holdPercentOf } from "./rideCard.js";
import { CardDeclined, chargeable, StripeRefused, type CardIntent, type StoredIntent } from "./stripe.js";
import "./cardSchema.js";
import { cardAttempt, checkWalletPaymentMethod, recordCardFailure } from "./cardLimits.js";
import { isWalletMethod } from "./walletAgreement.js";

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
 * Payment audit 2b (Fable 1, 2026-12-22): a raised offer uses the same step (prepareRaiseHold, trips/service.ts raisePrice;
 * key ride_hold_extra:<trip>:raise:<new price>). A refused or cancelled hold is noted, and the next try of the same price
 * sends a new key (:1, :2 …), because Stripe repeats its first answer on an old one (finding 13).
 * Owner 2026-12-25: every change here is the RIDER's own (route, raised offer, booked change). On an Apple Pay / Google Pay
 * ride she approves it in the wallet's sheet: the request brings the sheet's new payment method (walletPaymentMethodId) and
 * the missing part is held on THAT one; without it 402 wallet_no_higher_price and nothing is asked at Stripe. Apple Pay's
 * terms forbid confirming a saved method while the customer is in the app (docs.stripe.com/apple-pay/apple-pay-recurring).
 * The ride keeps its first hold and its own payment method.
 */
/** The wallet sheet's new payment method on the rider's dearer change (contract: walletPaymentMethodId). */
export const WalletPaymentMethodId = z.string().regex(/^pm_[A-Za-z0-9_]{1,250}$/).optional();

export type PreparedExtra = { intentId: string; amountMinor: number; holdEnd: Date; /** L-TWO-HOLDS: asked while the ride had no hold of its own. */ bare?: boolean };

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
export async function prepareExtraHold(db: Db, riderId: string, tripId: string, routeQuoteId: string, now: Date, paymentIntentId?: string, walletPaymentMethodId?: string): Promise<PreparedExtra | null> {
  const trip = await readOwnTrip(db, tripId, { actor: "rider", subjectId: riderId });
  const quote = await db.selectFrom("route_quotes").select(["total_minor", "fare_lines", "used_at"]).where("route_quote_id", "=", routeQuoteId).where("trip_id", "=", tripId).executeTakeFirst();
  if (!quote || quote.used_at !== null) return null; // the transaction gives the answer
  const amount = await neededExtra(db, trip, quote, now);
  if (amount <= 0) return null;
  return placeExtra(db, trip, amount, { key: `ride_hold_extra:${trip.trip_id}:${routeQuoteId}`, meta: { routeQuoteId }, approved: walletPaymentMethodId }, now, (card, pmId) => (paymentIntentId ? adoptExtraHold(db, card, trip, routeQuoteId, amount, { paymentIntentId, pmId }, now) : null));
}

/**
 * The Stripe step of a raised offer (payment audit 2b), with no transaction open. The app sends the SAME raise again after
 * the bank's check, with no new field: the ride's own waiting hold for that new price is found here. A waiting hold for
 * another new price is cancelled.
 */
export async function prepareRaiseHold(db: Db, trip: TripRow, fareMinor: number, fareLines: unknown, now: Date, walletPaymentMethodId?: string): Promise<PreparedExtra | null> {
  const family = `ride_hold_extra:${trip.trip_id}:raise:`;
  const key = `${family}${fareMinor}`;
  const card = cardFlows();
  if (card) {
    const other = await db.selectFrom("card_ops").select(["op_key", "stripe_id"]).where("ref_id", "=", trip.trip_id).where("kind", "=", "hold_extra").where("status", "=", "pending").where("stripe_id", "is not", null)
      .where(sql<boolean>`starts_with(op_key, ${family})`).where("op_key", "!=", key).where(sql<boolean>`NOT starts_with(op_key, ${`${key}:`})`).execute();
    for (const o of other) {
      await cancelLogged(card, o.stripe_id!);
      await recordOp(db, o.op_key, { id: o.stripe_id!, ok: false }, now);
    }
  }
  const amount = await neededExtra(db, trip, { total_minor: fareMinor, fare_lines: fareLines }, now);
  return amount > 0 ? placeExtra(db, trip, amount, { key, meta: { raiseTo: String(fareMinor) }, approved: walletPaymentMethodId }, now) : null;
}

/**
 * L-RESCHEDULE-HOLD: the Stripe step of a booked ride changed to a dearer ride, with no transaction open. Key
 * ride_hold_extra:<trip>:reschedule:<quoteId>; the same change sent again after the bank's check finds its own waiting hold.
 * A change that is not dearer for the card asks nothing, also when the first hold has run out (renewHold's work).
 */
export async function prepareBookedChangeHold(db: Db, trip: TripRow, quoteId: string, price: NewPrice, now: Date, walletPaymentMethodId?: string): Promise<PreparedExtra | null> {
  const amount = dearerForCard(trip, price) ? await neededExtra(db, trip, price, now) : 0;
  return amount > 0 ? placeExtra(db, trip, amount, { key: `ride_hold_extra:${trip.trip_id}:${BOOKED_CHANGE}${quoteId}`, meta: { quoteId }, approved: walletPaymentMethodId }, now) : null;
}
const BOOKED_CHANGE = "reschedule:";
const dearerForCard = (trip: TripRow, price: NewPrice): boolean => cardPays({ fare_minor: price.total_minor, wallet_applied_minor: trip.wallet_applied_minor, fare_lines: price.fare_lines }) > cardPays(trip);

/** In the change's transaction: the prepared hold is recorded (none = the change is refused); one the new price no longer needs is given back. */
export async function bookedChangeHold(trx: Trx, trip: TripRow, changed: TripRow, now: Date, prepared: PreparedExtra | null): Promise<void> {
  const price = { total_minor: changed.fare_minor, fare_lines: changed.fare_lines };
  if (dearerForCard(trip, price)) {
    await extraHoldForChange(trx, trip, price, `${BOOKED_CHANGE}${changed.quote_id}`, now, prepared);
    return;
  }
  if (trip.card_state !== "held" || trip.hold_expires_at === null || trip.hold_expires_at.getTime() <= now.getTime()) return;
  if (Number(trip.hold_amount_minor ?? 0) < holdAmountOf(cardPays(changed), await holdPercentOf(trx, trip.zone_id))) return;
  await trx.updateTable("trip_card_holds").set({ status: "to_release" }).where("trip_id", "=", trip.trip_id).where("status", "=", "held").where("change_id", "like", `${BOOKED_CHANGE}%`).execute();
}

type Card = NonNullable<ReturnType<typeof cardFlows>>;
/**
 * Auditor 2026-12-22, Fable 1; owner 2026-12-25: an Apple Pay / Google Pay ride cannot hold more than its sheet allowed
 * without a new approval. Its own word (no bank was asked, so nothing is counted), for each of the rider's dearer changes.
 */
export const NO_HIGHER_PRICE = "wallet_no_higher_price";
const noHigherPrice = (method: string | null) =>
  new ApiError("conflict", `This ${method === "google_pay" ? "Google Pay" : "Apple Pay"} ride cannot take a higher price. Choose another payment method first.`, { reason: NO_HIGHER_PRICE, httpStatus: 402 });
const bankAsks = (intentId: string) => new ApiError("conflict", "Your bank asks you to confirm this payment.", { reason: "payment_action_required", httpStatus: 402, details: [`paymentIntentId:${intentId}`] });

/** The ONE extra-hold step: a hold already waiting for this very price is used, else a new one is asked. */
async function placeExtra(db: Db, trip: TripRow, amount: number, ask: { key: string; meta: Record<string, string>; /** walletPaymentMethodId, used on a wallet ride only. */ approved: string | undefined }, now: Date, named: (card: Card, pmId: string) => Promise<PreparedExtra> | null = () => null): Promise<PreparedExtra> {
  const card = cardFlows();
  if (!card) throw new ApiError("unavailable", "Card payment is not available now.", { reason: "payments_unavailable" });
  const wallet = isWalletMethod(trip.payment_method) ? trip.payment_method : null;
  const pmId = wallet ? ask.approved : trip.payment_method_id;
  if (wallet && !pmId) throw noHigherPrice(wallet);
  if (!pmId) throw declined();
  const customerId = await customerOf(db, card, trip.rider_id, now);
  const adopted = named(card, pmId);
  if (adopted) return adopted;
  // The tries of this price before: each refused or cancelled one used up its key.
  const tried = await db.selectFrom("card_ops").select(["op_key", "status", "stripe_id"]).where("ref_id", "=", trip.trip_id).where("kind", "=", "hold_extra").where((eb) => eb.or([eb("op_key", "=", ask.key), sql<boolean>`starts_with(op_key, ${`${ask.key}:`})`])).execute();
  let used = tried.filter((t) => t.status === "declined").length;
  const waiting = tried.find((t) => t.status === "pending" && t.stripe_id !== null);
  if (waiting) {
    const found = await waitingHold(db, card, trip, amount, { key: waiting.op_key, id: waiting.stripe_id!, pmId }, now);
    if (found) return found;
    used += 1;
  }
  // Stripe refuses one key for two payment methods: a wallet's key names the approval it was asked for.
  const key = wallet ? `${ask.key}:${used}:${pmId}` : used > 0 ? `${ask.key}:${used}` : ask.key;
  const proven = trip.card_state !== null && trip.payment_intent_id !== null;
  const place = async (): Promise<PreparedExtra> => {
    await claimOp(db, { key, kind: "hold_extra", ref: trip.trip_id, payload: { amountMinor: amount } }, now);
    const refused = async (id: string | null) => {
      await recordOp(db, key, id ? { id, ok: false } : null, now);
      // v0.18.226 (contract.json#cardPayments.cardTestingLimits): a refused extra hold is one refused card attempt; not on a
      // ride whose card is already held (Fable 1, 2026-12-22): that card has proved itself. A wallet's new method has not:
      // cardAttempt below counts it.
      if (!proven && !wallet) await recordCardFailure(db, trip.rider_id, "route_change", now);
      return declined();
    };
    let intent: CardIntent;
    try {
      intent = await card.hold({ amountMinor: amount, currency: trip.currency, customerId, paymentMethodId: pmId, metadata: { purpose: "ride_fare_extra", tripId: trip.trip_id, riderId: trip.rider_id, ...ask.meta, op: key, ...(proven ? {} : { noHoldBefore: "true" }) }, idempotencyKey: key });
    } catch (e) {
      // As at booking (rideCard.ts): Stripe refusing the wallet's method itself (HTTP 400) is a refusal for the rider.
      if (e instanceof CardDeclined || (wallet && e instanceof StripeRefused)) throw await refused(null);
      throw e;
    }
    if (intent.status === "requires_action") {
      // Fable security M3: kept open for the app to finish (never cancelled here); only the id is named, never the secret.
      await db.updateTable("card_ops").set({ stripe_id: intent.id }).where("op_key", "=", key).where("status", "=", "pending").execute();
      throw bankAsks(intent.id);
    }
    if (intent.status !== "requires_capture") {
      await cancelLogged(card, intent.id);
      throw await refused(intent.id);
    }
    await recordOp(db, key, { id: intent.id, ok: true }, now);
    return { intentId: intent.id, amountMinor: amount, holdEnd: intent.captureBefore ?? new Date(now.getTime() + HOLD_LIFETIME_MS), bare: !proven };
  };
  if (!wallet) return place();
  // walletBinding and cardTestingLimits: a payment method new to the server, checked and limited as at a booking or a switch.
  return cardAttempt(db, trip.rider_id, "route_change", now, true, async (ctx) => {
    await checkWalletPaymentMethod(card, { method: wallet, paymentMethodId: pmId, customerId }, ctx);
    return place();
  });
}

/**
 * Leading session 2026-12-23 (small, L-TWO-HOLDS): a hold used after the bank's check keeps the "no hold before" mark of
 * its ask (Stripe metadata noHoldBefore), so a late hold placed during the check makes the change ask for a new price.
 */
const askedBare = (held: StoredIntent): boolean => (held.metadata as Record<string, string> | undefined)?.["noHoldBefore"] === "true";

/** The hold the bank wanted to check: used when the check is done, asked again while it is open; null = it cannot be used any more. */
async function waitingHold(db: Db, card: Card, trip: TripRow, amount: number, op: { key: string; id: string; /** The method this change is asked on now. */ pmId: string }, now: Date): Promise<PreparedExtra | null> {
  let held: StoredIntent;
  try {
    held = await card.retrieveIntent(op.id);
  } catch (e) {
    // Stripe does not know it (any more): nothing is held there, a new hold is asked.
    if (e instanceof StripeRefused) {
      await recordOp(db, op.key, { id: op.id, ok: false }, now);
      return null;
    }
    throw new ApiError("unavailable", "Card payment is not available now.", { reason: "payments_unavailable" });
  }
  const fits = held.amountMinor >= amount && held.currency === trip.currency && held.paymentMethodId === op.pmId;
  if (fits && held.status === "requires_action") throw bankAsks(held.id);
  if (fits && held.status === "requires_capture") {
    await recordOp(db, op.key, { id: held.id, ok: true }, now);
    return { intentId: held.id, amountMinor: held.amountMinor, holdEnd: held.captureBefore ?? new Date(now.getTime() + HOLD_LIFETIME_MS), bare: askedBare(held) };
  }
  if (held.status !== "canceled") await cancelLogged(card, held.id);
  await recordOp(db, op.key, { id: held.id, ok: false }, now);
  if (held.status !== "requires_payment_method") return null;
  // The bank's check failed: one refused card attempt.
  await recordCardFailure(db, trip.rider_id, "adopt", now);
  throw declined();
}

/** The repeat after a finished bank check: the named hold must be exactly this change's (Fable security M3). */
async function adoptExtraHold(db: Db, card: Card, trip: TripRow, routeQuoteId: string, amount: number, check: { paymentIntentId: string; pmId: string }, now: Date): Promise<PreparedExtra> {
  // v0.18.226: every refused adoption is one refused card attempt (cardTestingLimits, source adopt).
  const refuse = async () => {
    await recordCardFailure(db, trip.rider_id, "adopt", now);
    return declined();
  };
  let held: StoredIntent;
  try {
    held = await card.retrieveIntent(check.paymentIntentId);
  } catch (e) {
    // Stripe does not know it: refused like any wrong id. No answer from Stripe: nobody's refusal, tried again.
    if (e instanceof StripeRefused) throw await refuse();
    throw new ApiError("unavailable", "Card payment is not available now.", { reason: "payments_unavailable" });
  }
  const m = held.metadata;
  if (m["purpose"] !== "ride_fare_extra" || m["tripId"] !== trip.trip_id || m["riderId"] !== trip.rider_id || m["routeQuoteId"] !== routeQuoteId) throw await refuse();
  if (held.status !== "requires_capture" || held.amountMinor < amount || held.currency !== trip.currency) throw await refuse();
  // v0.18.226 walletBinding: the extra hold is on the ride's own payment method; on a wallet ride on the approval sent.
  if (held.paymentMethodId !== check.pmId) throw await refuse();
  if (await db.selectFrom("trip_card_holds").select("payment_intent_id").where("payment_intent_id", "=", held.id).executeTakeFirst()) throw await refuse();
  const key = held.metadata["op"] ?? `ride_hold_extra:${trip.trip_id}:${routeQuoteId}`;
  await recordOp(db, key, { id: held.id, ok: true }, now);
  return { intentId: held.id, amountMinor: held.amountMinor, holdEnd: held.captureBefore ?? new Date(now.getTime() + HOLD_LIFETIME_MS), bare: askedBare(held) };
}

/**
 * In PATCH's transaction (the trip locked): the extra hold this change needs is the prepared one. A change that needs
 * more than was prepared (the trip moved in between) is refused (version_mismatch: ask for a new price); one that needs
 * none leaves the prepared hold unrecorded (cancelled by dropUnusedExtraHold). L-TWO-HOLDS: the same answer when the card job
 * placed the ride's own hold in between: the prepared one was asked for the whole price.
 */
export async function extraHoldForChange(trx: Trx, trip: TripRow, price: NewPrice, changeId: string, now: Date, prepared: PreparedExtra | null = null): Promise<string | null> {
  const amount = await neededExtra(trx, trip, price, now);
  if (amount <= 0) return null;
  if (!prepared || prepared.amountMinor < amount || (prepared.bare && trip.card_state === "held")) throw new ApiError("version_mismatch", "The trip changed since this price. Ask for a new one.");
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
  if (row) return;
  await cancelHoldQuietly(prepared.intentId);
  // Its key is used up: Stripe would answer the same price with this cancelled hold.
  await db.updateTable("card_ops").set({ status: "declined" }).where("kind", "=", "hold_extra").where("stripe_id", "=", prepared.intentId).execute();
}

/** The change was refused, withdrawn or expired: its extra hold is released by the card job (no Stripe call here). */
export async function releaseExtraHold(trx: Trx, tripId: string, changeId: string): Promise<void> {
  await trx.updateTable("trip_card_holds").set({ status: "to_release" }).where("trip_id", "=", tripId).where("change_id", "=", changeId).where("status", "=", "held").execute();
}
