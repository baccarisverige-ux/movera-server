import { sql } from "kysely";
import { liveDocument } from "../config/service.js";
import type { Executor, Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { ApiError, badRequest } from "../http/errors.js";
import { newId } from "../ids.js";
import { cardSettingsOf, holdAmountOf, isCardMethod } from "./cardZone.js";
import { CardDeclined, STRIPE_CURRENCIES, type CardIntent, type StripeApi, type StripeCardApi } from "./stripe.js";
import "./cardSchema.js";

/**
 * v0.18.223 (contract.json#cardPayments; CARD-APPLEPAY, owner 2026-12-14, Stripe TEST mode). Ride fares by card or
 * Apple Pay, next to pay in car:
 *   - hold: at booking (live and booked rides) a manual-capture PaymentIntent of ceil(price × (100 + holdPercent) / 100)
 *     on the rider's card; refused = 402 payment_declined and nothing is booked (the booking transaction rolls back);
 *   - renewal: a hold that would end before the ride is placed again (a new hold, then the old one is cancelled);
 *   - settle: when the trip ends, the final price is captured (the rest released); above the hold the difference is
 *     charged off-session; a free cancel releases the hold; a cancel / no-show fee captures the fee only;
 *   - debt: what the card refused after the ride is a card debt (rider_card_debts): never in the wallet balance, so it
 *     never counts toward maxRiderDebt and never blocks booking; retried after 1 h, 24 h, 72 h (one idempotency key per
 *     try, so a repeated run never charges twice), then charged with the rider's next card payment.
 * Every Stripe call is made inside the caller's transaction, after the row lock, with a key that names the trip or debt.
 * The fee (rider_fee) and driver invoice (driver_invoice) flows are not touched.
 */

let server: StripeApi | null = null;
/** buildApp sets the server's Stripe client (the sweep runs in the same process). */
export function setCardStripe(stripe: StripeApi | null): void {
  server = stripe;
}
/** The card flows of this server copy, or null (Stripe off, or a client without card flows). */
export const cardFlows = (): StripeCardApi | null => server?.card ?? null;
export const cardServer = (): StripeApi | null => (server?.card ? server : null);

/** Stripe card authorisations end after 7 days; a hold is renewed one day before (6 days after it was placed). */
/**
 * Fable security 2: a hold lasts until the card network's capture_before (Stripe reads it back on the charge). When
 * Stripe does not say, 5 days are assumed: Visa's merchant-initiated holds end after 5 days (7 for the others).
 */
export const HOLD_LIFETIME_MS = 5 * 24 * 60 * 60 * 1000;
export const RENEW_BEFORE_MS = 24 * 60 * 60 * 1000;
/** A booked ride gets ONE new hold about a day before pickup (never a chain), when its hold would not cover the ride. */
export const REHOLD_BEFORE_PICKUP_MS = 24 * 60 * 60 * 1000;
export const RIDE_COVER_MS = 12 * 60 * 60 * 1000;
const holdEndOf = (intent: CardIntent, now: Date): Date => intent.captureBefore ?? new Date(now.getTime() + HOLD_LIFETIME_MS);
/** Fable security 12: a failed cancel is logged by id only (never a body); the orphan sweep tries again. */
async function cancelLogged(card: StripeCardApi, intentId: string): Promise<void> {
  await card.cancel(intentId).catch(() => console.warn(JSON.stringify({ msg: "stripe: hold cancel failed; the orphan sweep tries again", paymentIntentId: intentId })));
}
/** contract.json#cardPayments.debt: retries after 1 h, 24 h and 72 h (from the debt), then the next payment. */
export const DEBT_RETRY_HOURS: readonly number[] = [1, 24, 72];
const HOUR_MS = 60 * 60 * 1000;

const declined = () => new ApiError("conflict", "Your card was declined. Choose another card or pay in the car.", { reason: "payment_declined", httpStatus: 402 });

/** The rider's Stripe customer, made once (the idempotency key and the unique row keep it one). */
export async function customerOf(trx: Trx, card: StripeCardApi, riderId: string, now: Date): Promise<string> {
  const row = await trx.selectFrom("rider_stripe_customers").select("customer_id").where("rider_id", "=", riderId).executeTakeFirst();
  if (row) return row.customer_id;
  const made = await card.createCustomer({ riderId, idempotencyKey: `customer:${riderId}` });
  await trx.insertInto("rider_stripe_customers").values({ rider_id: riderId, customer_id: made.id, created_at: now }).onConflict((oc) => oc.column("rider_id").doNothing()).execute();
  return (await trx.selectFrom("rider_stripe_customers").select("customer_id").where("rider_id", "=", riderId).executeTakeFirstOrThrow()).customer_id;
}

/** The zone's hold extra % (RiderAppConfig.cardPayments.holdPercent, default 20). */
async function holdPercentOf(ex: Executor, zoneId: string): Promise<number> {
  const doc = await liveDocument(ex, "rider_app_config", zoneId);
  const zone = await ex.selectFrom("zones").select("country").where("zone_id", "=", zoneId).executeTakeFirst();
  return cardSettingsOf(doc?.document, zone?.country).holdPercent;
}

/**
 * POST /trips (contract.json#cardPayments.hold): the hold on a card / Apple Pay trip just inserted in this transaction.
 * amountMinor = what the card pays (the fare less the wallet part). A refused card throws 402 payment_declined, so the
 * booking rolls back and nothing is booked.
 */
export async function cardHoldAtBooking(trx: Trx, trip: { tripId: string; riderId: string; zoneId: string; method: string; paymentMethodId: string | null; currency: string; amountMinor: number }, now: Date): Promise<string | null> {
  if (!isCardMethod(trip.method)) return null;
  const card = cardFlows();
  if (!card) throw new ApiError("unavailable", "Card payment is not available now.", { reason: "payments_unavailable" });
  if (!STRIPE_CURRENCIES.has(trip.currency)) throw badRequest("This payment method cannot be used. Choose another one.", "payment_method_not_available");
  if (!trip.paymentMethodId) throw badRequest("Choose a card first.", "payment_method_required");
  const holdMinor = holdAmountOf(Math.max(0, trip.amountMinor), await holdPercentOf(trx, trip.zoneId));
  if (holdMinor <= 0) return null; // the wallet pays it all: nothing to hold
  let intent: CardIntent;
  let paymentMethodId = trip.paymentMethodId;
  if (trip.paymentMethodId.startsWith("pi_")) {
    // Fable 2026-12-14 (1, 3-D Secure): the second POST /trips after the rider finished the bank's check in Stripe's
    // sheet names the hold the first one made (402 payment_action_required). It must be this rider's, held, and cover
    // the hold of THIS price; it is adopted, never placed twice.
    const held = await card.retrieveIntent(trip.paymentMethodId);
    if (held.metadata["riderId"] !== trip.riderId || held.metadata["purpose"] !== "ride_fare" || held.status !== "requires_capture" || held.amountMinor < holdMinor || held.currency !== trip.currency || !held.paymentMethodId) throw declined();
    const taken = await trx.selectFrom("trips").select("trip_id").where("payment_intent_id", "=", held.id).executeTakeFirst();
    if (taken) throw declined();
    intent = held;
    paymentMethodId = held.paymentMethodId;
  } else {
    if (trip.method === "card") {
      const saved = await trx.selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", trip.paymentMethodId).where("rider_id", "=", trip.riderId).where("removed_at", "is", null).executeTakeFirst();
      if (!saved) throw badRequest("This card is not one of your saved cards.", "card_not_found");
    }
    const customerId = await customerOf(trx, card, trip.riderId, now);
    try {
      intent = await card.hold({ amountMinor: holdMinor, currency: trip.currency, customerId, paymentMethodId: trip.paymentMethodId, metadata: { purpose: "ride_fare", tripId: trip.tripId, riderId: trip.riderId }, idempotencyKey: `ride_hold:${trip.tripId}` });
    } catch (e) {
      if (e instanceof CardDeclined) throw declined();
      throw e;
    }
    if (intent.status === "requires_action" && intent.clientSecret) {
      // Fable 2026-12-14 (1): on-session SCA is not a decline. Nothing is booked; the app finishes the check with this
      // client secret (GET /rider/cards/intents/{id}: never in the error, so never in a log or Sentry) and books again with paymentMethodId = the PaymentIntent id. A check never finished is cancelled
      // by the orphan sweep (cancelOrphanHolds).
      throw new ApiError("conflict", "Your bank asks you to confirm this payment.", { reason: "payment_action_required", httpStatus: 402, details: [`paymentIntentId:${intent.id}`] });
    }
    if (intent.status !== "requires_capture") {
      await cancelLogged(card, intent.id);
      throw declined();
    }
  }
  // Fable money fix 3: trips_payment_intent_once (0172) keeps one trip per hold; a second booking racing for the same
  // 3-D Secure hold is declined (a savepoint keeps the booking transaction usable for that answer).
  await sql`SAVEPOINT card_hold_claim`.execute(trx);
  try {
    await trx
    .updateTable("trips")
    .set({ payment_intent_id: intent.id, payment_method_id: paymentMethodId, hold_amount_minor: holdMinor, hold_expires_at: holdEndOf(intent, now), card_state: "held", payment_status: "authorized" })
    .where("trip_id", "=", trip.tripId)
    .execute();
    await sql`RELEASE SAVEPOINT card_hold_claim`.execute(trx);
  } catch (error) {
    await sql`ROLLBACK TO SAVEPOINT card_hold_claim`.execute(trx);
    if ((error as { constraint?: string }).constraint === "trips_payment_intent_once") throw declined();
    throw error;
  }
  return intent.id;
}

/** Cancels a hold whose booking failed after it was placed (never throws: the orphan sweep is the second net). */
export async function cancelHoldQuietly(intentId: string): Promise<void> {
  const card = cardFlows();
  if (card) await cancelLogged(card, intentId);
}

/** Fable 2026-12-14 (2): ride holds at Stripe with no trip (a booking that failed or was never finished) are cancelled. */
export const ORPHAN_AFTER_MS = 30 * 60 * 1000;
export async function cancelOrphanHolds(ex: Executor, now: Date): Promise<number> {
  const card = cardFlows();
  if (!card) return 0;
  let cancelled = 0;
  for (const h of await card.openHolds({ createdBefore: new Date(now.getTime() - ORPHAN_AFTER_MS), createdAfter: new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000) })) {
    if (h.metadata["purpose"] !== "ride_fare") continue;
    const trip = await ex.selectFrom("trips").select("trip_id").where("payment_intent_id", "=", h.id).executeTakeFirst();
    if (trip) continue;
    await cancelLogged(card, h.id);
    cancelled++;
  }
  return cancelled;
}

type HeldTrip = Pick<TripRow, "trip_id" | "rider_id" | "zone_id" | "status" | "currency" | "fare_minor" | "wallet_applied_minor" | "payment_status" | "payment_method_id" | "ended_at"> & {
  payment_intent_id: string | null;
  hold_amount_minor: string | null;
  hold_expires_at: Date | null;
};

const PAID_END = new Set(["captured", "partially_refunded", "refunded"]);
/** What the card owes at the end: the fare less the wallet part on a paid end (complete, fee, early end), else 0. */
export const cardDueOf = (trip: Pick<HeldTrip, "status" | "payment_status" | "fare_minor" | "wallet_applied_minor">): number =>
  trip.status === "completed" || PAID_END.has(trip.payment_status ?? "") ? Math.max(0, Number(trip.fare_minor ?? 0) - Number(trip.wallet_applied_minor ?? 0)) : 0;

async function openDebt(trx: Trx, trip: HeldTrip, amountMinor: number, now: Date): Promise<void> {
  await trx
    .insertInto("rider_card_debts")
    .values({ debt_id: newId("cdb", now.getTime()), rider_id: trip.rider_id, trip_id: trip.trip_id, currency: trip.currency, amount_minor: amountMinor, payment_method_id: trip.payment_method_id, retries: 0, next_retry_at: new Date(now.getTime() + DEBT_RETRY_HOURS[0]! * HOUR_MS), status: "open", created_at: now, paid_at: null })
    .onConflict((oc) => oc.column("trip_id").doNothing())
    .execute();
}

/** Off-session charge; true when paid. A refused card is false (never an exception). */
async function chargeOk(card: StripeCardApi, input: Parameters<StripeCardApi["charge"]>[0]): Promise<boolean> {
  try {
    return (await card.charge(input)).status === "succeeded";
  } catch (e) {
    if (e instanceof CardDeclined) return false;
    throw e;
  }
}

/**
 * contract.json#cardPayments.capture: one ended trip whose card is still held (row locked by the caller). Final ≤ hold:
 * capture final, the rest is released. Final > hold: capture the hold, charge the difference off-session; refused = debt.
 * 0 (free cancel): the hold is cancelled. A capture Stripe refuses (an expired hold) is charged off-session instead.
 */
export async function settleTrip(trx: Trx, card: StripeCardApi, trip: HeldTrip, now: Date): Promise<"captured" | "released" | "debt"> {
  const intentId = trip.payment_intent_id!;
  // A hold past its deadline (or cancelled by Stripe) captures nothing: the whole price is charged off-session.
  const holdGone = trip.hold_expires_at !== null && trip.hold_expires_at.getTime() <= now.getTime();
  const hold = holdGone ? 0 : Number(trip.hold_amount_minor ?? 0);
  const due = cardDueOf(trip);
  const done = async (state: "captured" | "released" | "debt", captured: number) => {
    await trx.updateTable("trips").set({ card_state: state, card_captured_minor: captured }).where("trip_id", "=", trip.trip_id).execute();
    return state;
  };
  if (due <= 0) {
    if (!holdGone) await cancelLogged(card, intentId);
    return done("released", 0);
  }
  const customerId = await customerOf(trx, card, trip.rider_id, now);
  const take = Math.min(due, hold);
  let captured = 0;
  if (take > 0) try {
    const c = await card.capture({ paymentIntentId: intentId, amountMinor: take, idempotencyKey: `ride_capture:${trip.trip_id}` });
    if (c.status === "succeeded") captured = take;
  } catch (e) {
    if (!(e instanceof CardDeclined)) throw e;
  }
  const rest = due - captured;
  if (rest > 0 && trip.payment_method_id) {
    if (await chargeOk(card, { amountMinor: rest, currency: trip.currency, customerId, paymentMethodId: trip.payment_method_id, metadata: { purpose: "ride_extra", tripId: trip.trip_id }, idempotencyKey: `ride_extra:${trip.trip_id}` })) captured += rest;
  }
  if (captured < due) {
    await openDebt(trx, trip, due - captured, now);
    return done("debt", captured);
  }
  // contract.json#cardPayments.debt: an old card debt past its retries is taken with this next card payment.
  await chargeNextPaymentDebts(trx, card, trip, customerId, now);
  return done("captured", captured);
}

async function chargeNextPaymentDebts(trx: Trx, card: StripeCardApi, trip: HeldTrip, customerId: string, now: Date): Promise<void> {
  if (!trip.payment_method_id) return;
  const debts = await trx.selectFrom("rider_card_debts").selectAll().where("rider_id", "=", trip.rider_id).where("currency", "=", trip.currency).where("status", "=", "next_payment").forUpdate().skipLocked().execute();
  for (const d of debts) {
    const ok = await chargeOk(card, { amountMinor: Number(d.amount_minor), currency: d.currency, customerId, paymentMethodId: trip.payment_method_id, metadata: { purpose: "ride_debt", debtId: d.debt_id, tripId: trip.trip_id }, idempotencyKey: `card_debt:${d.debt_id}:next:${trip.trip_id}` });
    if (ok) await trx.updateTable("rider_card_debts").set({ status: "paid", paid_at: now, paid_by: trip.trip_id }).where("debt_id", "=", d.debt_id).execute();
  }
}

/** One debt retry (row locked by the caller). Retries 1, 2, 3 at 1 h, 24 h, 72 h; after the third: the next payment. */
export async function retryDebt(trx: Trx, card: StripeCardApi, debt: { debt_id: string; rider_id: string; currency: string; amount_minor: string; payment_method_id: string | null; retries: number; created_at: Date }, now: Date): Promise<"paid" | "open" | "next_payment"> {
  const customerId = await customerOf(trx, card, debt.rider_id, now);
  const ok = debt.payment_method_id
    ? await chargeOk(card, { amountMinor: Number(debt.amount_minor), currency: debt.currency, customerId, paymentMethodId: debt.payment_method_id, metadata: { purpose: "ride_debt", debtId: debt.debt_id }, idempotencyKey: `card_debt:${debt.debt_id}:${debt.retries}` })
    : false;
  if (ok) {
    await trx.updateTable("rider_card_debts").set({ status: "paid", paid_at: now, paid_by: "retry", retries: debt.retries + 1, next_retry_at: null }).where("debt_id", "=", debt.debt_id).execute();
    return "paid";
  }
  const retries = debt.retries + 1;
  const nextHours = DEBT_RETRY_HOURS[retries];
  const status = nextHours === undefined ? "next_payment" : "open";
  await trx.updateTable("rider_card_debts").set({ retries, status, next_retry_at: nextHours === undefined ? null : new Date(debt.created_at.getTime() + nextHours * HOUR_MS) }).where("debt_id", "=", debt.debt_id).execute();
  return status;
}

/** A hold that ends before its (booked) ride is placed again; the old one is cancelled once the new one holds. */
export async function renewHold(trx: Trx, card: StripeCardApi, trip: HeldTrip, now: Date): Promise<boolean> {
  const customerId = await customerOf(trx, card, trip.rider_id, now);
  if (!trip.payment_method_id || !trip.hold_expires_at) return false;
  let intent;
  try {
    intent = await card.hold({ amountMinor: Number(trip.hold_amount_minor), currency: trip.currency, customerId, paymentMethodId: trip.payment_method_id, metadata: { purpose: "ride_fare", tripId: trip.trip_id, riderId: trip.rider_id, renewal: "1" }, idempotencyKey: `ride_hold:${trip.trip_id}:${trip.hold_expires_at.getTime()}` });
  } catch (e) {
    if (e instanceof CardDeclined) return false;
    throw e;
  }
  if (intent.status !== "requires_capture") {
    await cancelLogged(card, intent.id);
    return false;
  }
  await cancelLogged(card, trip.payment_intent_id!);
  await trx.updateTable("trips").set({ payment_intent_id: intent.id, hold_expires_at: holdEndOf(intent, now) }).where("trip_id", "=", trip.trip_id).execute();
  return true;
}

const HELD_COLUMNS = ["trip_id", "rider_id", "zone_id", "status", "currency", "fare_minor", "wallet_applied_minor", "payment_status", "payment_method_id", "ended_at", "payment_intent_id", "hold_amount_minor", "hold_expires_at"] as const;

/**
 * The card sweep (one run): ended trips still held are settled, holds about to end are renewed, debts due are retried.
 * Each row is taken with FOR UPDATE SKIP LOCKED, so two copies never work on the same trip or debt.
 */
export async function cardSweep(trx: Trx, now: Date, limit = 50): Promise<{ settled: number; renewed: number; retried: number }> {
  const card = cardFlows();
  const out = { settled: 0, renewed: 0, retried: 0 };
  if (!card) return out;
  const ended = await trx.selectFrom("trips").select(HELD_COLUMNS).where("card_state", "=", "held").where("ended_at", "is not", null).orderBy("ended_at").limit(limit).forUpdate().skipLocked().execute();
  for (const trip of ended) {
    await settleTrip(trx, card, trip as HeldTrip, now);
    out.settled++;
  }
  // A live ride: a new hold a day before its hold ends. A booked ride: ONE new hold about a day before pickup, only when
  // the booking hold would not cover the ride (Fable security 2); before that its booking hold may simply run out.
  const soon = new Date(now.getTime() + RENEW_BEFORE_MS);
  const ending = await trx
    .selectFrom("trips")
    .select(HELD_COLUMNS)
    .where("card_state", "=", "held")
    .where("ended_at", "is", null)
    .where((eb) =>
      eb.or([
        eb.and([eb("kind", "=", "live"), eb("hold_expires_at", "<=", soon)]),
        eb.and([eb("kind", "=", "scheduled"), eb("scheduled_at", "<=", new Date(now.getTime() + REHOLD_BEFORE_PICKUP_MS)), eb("hold_expires_at", "<", sql<Date>`scheduled_at + interval '12 hours'`)]),
      ]),
    )
    .limit(limit)
    .forUpdate()
    .skipLocked()
    .execute();
  for (const trip of ending) if (await renewHold(trx, card, trip as HeldTrip, now)) out.renewed++;
  const due = await trx.selectFrom("rider_card_debts").select(["debt_id", "rider_id", "currency", "amount_minor", "payment_method_id", "retries", "created_at"]).where("status", "=", "open").where("next_retry_at", "<=", now).limit(limit).forUpdate().skipLocked().execute();
  for (const debt of due) {
    await retryDebt(trx, card, debt, now);
    out.retried++;
  }
  return out;
}

/** GET for the rider app's debt notice: the open card debts (contract.json#cardPayments.debt). */
export async function riderCardDebts(ex: Executor, riderId: string) {
  const rows = await ex.selectFrom("rider_card_debts").select(["debt_id", "trip_id", "currency", "amount_minor", "retries", "status"]).where("rider_id", "=", riderId).where("status", "<>", "paid").orderBy("created_at").execute();
  return rows.map((r) => ({ debtId: r.debt_id, tripId: r.trip_id, amount: { amountMinor: Number(r.amount_minor), currency: r.currency }, retries: r.retries, status: r.status }));
}

/**
 * Admin refund of a card trip (contract.json#cardPayments.refunds): the card part goes back to the card (one key per
 * refund). The driver's share of a refund taken from him is netted from his next weekly transfer (the existing
 * "Take from driver" adjustment), which reverses his part of the ride's transfer.
 */
export async function refundCardPart(trip: { trip_id: string; payment_intent_id?: string | null; card_state?: string | null; card_captured_minor?: string | number | null }, refundMinor: number, priorRefunds: number): Promise<void> {
  if (!trip.payment_intent_id || trip.card_state !== "captured" && trip.card_state !== "debt") return;
  const stripe = cardServer();
  const onCard = Math.min(refundMinor, Number(trip.card_captured_minor ?? 0));
  if (!stripe || onCard <= 0) return;
  await stripe.refund({ paymentIntentId: trip.payment_intent_id, amountMinor: onCard, idempotencyKey: `card_refund:${trip.trip_id}:${onCard}:${priorRefunds}` });
}
