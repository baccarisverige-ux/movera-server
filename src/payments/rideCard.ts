import { sql } from "kysely";
import { liveDocument } from "../config/service.js";
import type { Db, Executor, Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { ApiError, badRequest } from "../http/errors.js";
import { newId } from "../ids.js";
import { cardSettingsOf, holdAmountOf, isCardMethod } from "./cardZone.js";
import { CardDeclined, STRIPE_CURRENCIES, type CardIntent, type StripeApi, type StripeCardApi } from "./stripe.js";
import { noteFailure, noteSuccess, notBackedOff, stripeOnce, type OpAnswer } from "./cardOps.js";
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
 * The job's Stripe calls go through the card_ops outbox with no transaction open (cardOps.ts); the booking hold is made
 * inside POST /trips (its 402 must undo the booking) and is cancelled again if that transaction fails.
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
export async function cancelLogged(card: StripeCardApi, intentId: string): Promise<void> {
  await card.cancel(intentId).catch(() => console.warn(JSON.stringify({ msg: "stripe: hold cancel failed; the orphan sweep tries again", paymentIntentId: intentId })));
}
/** contract.json#cardPayments.debt: retries after 1 h, 24 h and 72 h (from the debt), then the next payment. */
export const DEBT_RETRY_HOURS: readonly number[] = [1, 24, 72];
const HOUR_MS = 60 * 60 * 1000;

export const declined = () => new ApiError("conflict", "Your card was declined. Choose another card or pay in the car.", { reason: "payment_declined", httpStatus: 402 });

/** The rider's Stripe customer, made once (the idempotency key and the unique row keep it one). */
export async function customerOf(trx: Executor, card: StripeCardApi, riderId: string, now: Date): Promise<string> {
  const row = await trx.selectFrom("rider_stripe_customers").select("customer_id").where("rider_id", "=", riderId).executeTakeFirst();
  if (row) return row.customer_id;
  const made = await card.createCustomer({ riderId, idempotencyKey: `customer:${riderId}` });
  await trx.insertInto("rider_stripe_customers").values({ rider_id: riderId, customer_id: made.id, created_at: now }).onConflict((oc) => oc.column("rider_id").doNothing()).execute();
  return (await trx.selectFrom("rider_stripe_customers").select("customer_id").where("rider_id", "=", riderId).executeTakeFirstOrThrow()).customer_id;
}

/** The zone's hold extra % (RiderAppConfig.cardPayments.holdPercent, default 20). */
export async function holdPercentOf(ex: Executor, zoneId: string): Promise<number> {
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
    if (h.metadata["purpose"] !== "ride_fare" && h.metadata["purpose"] !== "ride_fare_extra") continue;
    const trip = h.metadata["purpose"] === "ride_fare"
      ? await ex.selectFrom("trips").select("trip_id").where("payment_intent_id", "=", h.id).executeTakeFirst()
      : await ex.selectFrom("trip_card_holds").select("trip_id").where("payment_intent_id", "=", h.id).executeTakeFirst();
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
export const cardDueOf = (trip: Pick<HeldTrip, "status" | "payment_status" | "fare_minor" | "wallet_applied_minor"> & { cash_collected_minor?: string | number | null }): number =>
  trip.status === "completed" || PAID_END.has(trip.payment_status ?? "") ? Math.max(0, Number(trip.fare_minor ?? 0) - Number(trip.wallet_applied_minor ?? 0) - Number(trip.cash_collected_minor ?? 0)) : 0;

async function openDebt(trx: Trx, trip: HeldTrip, amountMinor: number, now: Date): Promise<void> {
  await trx
    .insertInto("rider_card_debts")
    .values({ debt_id: newId("cdb", now.getTime()), rider_id: trip.rider_id, trip_id: trip.trip_id, currency: trip.currency, amount_minor: amountMinor, payment_method_id: trip.payment_method_id, retries: 0, next_retry_at: new Date(now.getTime() + DEBT_RETRY_HOURS[0]! * HOUR_MS), status: "open", created_at: now, paid_at: null })
    .onConflict((oc) => oc.column("trip_id").doNothing())
    .execute();
}

/** The answer of an off-session charge as the outbox records it (succeeded = paid; anything else = refused). */
const chargeAnswer = (i: CardIntent | StoredIntentLike): OpAnswer => ({ id: i.id, ok: i.status === "succeeded", result: { availableOn: (i as CardIntent).availableOn?.toISOString() ?? null } });
/** Stripe's usual card settlement (funds available) when a charge does not say: 7 days. */
export const SETTLE_FALLBACK_MS = 7 * 24 * 60 * 60 * 1000;
type StoredIntentLike = { id: string; status: string };

/** Off-session charge through the outbox (contract.json#cardPayments; Fable deep audit C1); true when paid. */
async function chargeOnce(db: Db, card: StripeCardApi, key: string, ref: string, input: Omit<Parameters<StripeCardApi["charge"]>[0], "idempotencyKey">, now: Date): Promise<boolean> {
  return (await chargeOnceOp(db, card, key, ref, input, now)).status === "done";
}
async function chargeOnceOp(db: Db, card: StripeCardApi, key: string, ref: string, input: Omit<Parameters<StripeCardApi["charge"]>[0], "idempotencyKey">, now: Date) {
  return stripeOnce(
    db,
    { key, kind: "charge", ref },
    now,
    async () => chargeAnswer(await card.charge({ ...input, metadata: { ...input.metadata, op: key }, idempotencyKey: key })),
    async () => {
      const found = await card.findIntentByOp(key);
      return found ? chargeAnswer(found) : null;
    },
  );
}

/**
 * contract.json#cardPayments.capture: one ended trip whose card is still held. Final ≤ hold: capture final, the rest is
 * released. Final > hold: capture the hold, charge the difference off-session; refused = debt. 0 (free cancel): the
 * hold is cancelled. A capture Stripe refuses (an expired hold) is charged off-session instead.
 * Fable deep audit C1 / H3: every Stripe call goes through the outbox with no transaction open; the trip is then locked
 * in one short transaction, checked to be still this hold, and the result recorded.
 */
export async function settleTrip(db: Db, card: StripeCardApi, trip: HeldTrip, now: Date): Promise<"captured" | "released" | "debt" | "skipped"> {
  const intentId = trip.payment_intent_id!;
  // A hold past its deadline (or cancelled by Stripe) captures nothing: the whole price is charged off-session.
  const holdGone = trip.hold_expires_at !== null && trip.hold_expires_at.getTime() <= now.getTime();
  const hold = holdGone ? 0 : Number(trip.hold_amount_minor ?? 0);
  const due = cardDueOf(trip);
  // Deep audit H2 (settled funds): the latest moment the ride's card money is available in Movera's balance. Unknown
  // (Stripe did not say) = SETTLE_FALLBACK_MS after now, so the driver's share is never sent before it is there.
  let availableOn: Date | null = null;
  const seen = (op: { result: Record<string, unknown> }) => {
    const at = typeof op.result["availableOn"] === "string" ? new Date(op.result["availableOn"]) : new Date(now.getTime() + SETTLE_FALLBACK_MS);
    if (!availableOn || at > availableOn) availableOn = at;
  };
  const record = (state: "captured" | "released" | "debt", captured: number) =>
    db.transaction().execute(async (trx) => {
      const row = await trx.selectFrom("trips").select(["card_state", "payment_intent_id"]).where("trip_id", "=", trip.trip_id).forUpdate().executeTakeFirst();
      if (row?.card_state !== "held" || row.payment_intent_id !== intentId) return "skipped" as const;
      await trx.updateTable("trips").set({ card_state: state, card_captured_minor: captured, card_available_on: captured > 0 ? availableOn : null }).where("trip_id", "=", trip.trip_id).execute();
      if (state === "debt") await openDebt(trx, trip, due - captured, now);
      return state;
    });
  // Owner rule 2026-12-14: the extra holds of route changes (oldest first), captured after the first hold.
  const extras = await db.selectFrom("trip_card_holds").selectAll().where("trip_id", "=", trip.trip_id).where("status", "=", "held").orderBy("created_at").execute();
  const releaseExtra = async (x: (typeof extras)[number]) => {
    if (x.hold_expires_at.getTime() > now.getTime()) await cancelLogged(card, x.payment_intent_id);
    await db.updateTable("trip_card_holds").set({ status: "released" }).where("payment_intent_id", "=", x.payment_intent_id).where("status", "=", "held").execute();
  };
  if (due <= 0) {
    if (!holdGone) await cancelLogged(card, intentId);
    for (const x of extras) await releaseExtra(x);
    return record("released", 0);
  }
  const customerId = await customerOf(db, card, trip.rider_id, now);
  const take = Math.min(due, hold);
  let captured = 0;
  if (take > 0) {
    const key = `ride_capture:${trip.trip_id}`;
    const op = await stripeOnce(
      db,
      { key, kind: "capture", ref: trip.trip_id },
      now,
      async () => {
        const c = await card.capture({ paymentIntentId: intentId, amountMinor: take, idempotencyKey: key });
        return { id: c.id, ok: c.status === "succeeded", result: { availableOn: c.availableOn?.toISOString() ?? null } };
      },
      async () => {
        const i = await card.retrieveIntent(intentId);
        return i.status === "succeeded" ? { id: i.id, ok: true } : i.status === "canceled" ? { id: i.id, ok: false } : null;
      },
    );
    if (op.status === "done") {
      captured = take;
      seen(op);
    }
  }
  for (const x of extras) {
    const left = due - captured;
    if (left <= 0 || x.hold_expires_at.getTime() <= now.getTime()) {
      await releaseExtra(x);
      continue;
    }
    const amount = Math.min(left, Number(x.amount_minor));
    const key = `ride_capture:${trip.trip_id}:${x.payment_intent_id}`;
    const op = await stripeOnce(
      db,
      { key, kind: "capture", ref: trip.trip_id },
      now,
      async () => {
        const c = await card.capture({ paymentIntentId: x.payment_intent_id, amountMinor: amount, idempotencyKey: key });
        return { id: c.id, ok: c.status === "succeeded", result: { availableOn: c.availableOn?.toISOString() ?? null } };
      },
      async () => {
        const i = await card.retrieveIntent(x.payment_intent_id);
        return i.status === "succeeded" ? { id: i.id, ok: true } : i.status === "canceled" ? { id: i.id, ok: false } : null;
      },
    );
    if (op.status === "done") {
      captured += amount;
      seen(op);
      await db.updateTable("trip_card_holds").set({ status: "captured", captured_minor: amount }).where("payment_intent_id", "=", x.payment_intent_id).execute();
    } else {
      await db.updateTable("trip_card_holds").set({ status: "released" }).where("payment_intent_id", "=", x.payment_intent_id).where("status", "=", "held").execute();
    }
  }
  const rest = due - captured;
  if (rest > 0 && trip.payment_method_id) {
    const extra = await chargeOnceOp(db, card, `ride_extra:${trip.trip_id}`, trip.trip_id, { amountMinor: rest, currency: trip.currency, customerId, paymentMethodId: trip.payment_method_id, metadata: { purpose: "ride_extra", tripId: trip.trip_id } }, now);
    if (extra.status === "done") {
      captured += rest;
      seen(extra);
    }
  }
  if (captured < due) return record("debt", captured);
  const state = await record("captured", captured);
  // contract.json#cardPayments.debt: an old card debt past its retries is taken with this next card payment.
  if (state === "captured") await chargeNextPaymentDebts(db, card, trip, customerId, now);
  return state;
}

/**
 * Debts past their retries, charged with this trip's card payment. Each debt is claimed first (paid_by = claim:<trip>,
 * one short write), so two trips never charge the same debt; a refused charge gives the claim back.
 */
async function chargeNextPaymentDebts(db: Db, card: StripeCardApi, trip: HeldTrip, customerId: string, now: Date): Promise<void> {
  if (!trip.payment_method_id) return;
  const claim = `claim:${trip.trip_id}`;
  const debts = await db
    .updateTable("rider_card_debts")
    .set({ paid_by: claim })
    .where("rider_id", "=", trip.rider_id)
    .where("currency", "=", trip.currency)
    .where("status", "=", "next_payment")
    .where((eb) => eb.or([eb("paid_by", "is", null), eb("paid_by", "=", claim)]))
    .returning(["debt_id", "amount_minor", "currency"])
    .execute();
  for (const d of debts) {
    const ok = await chargeOnce(db, card, `card_debt:${d.debt_id}:next:${trip.trip_id}`, d.debt_id, { amountMinor: Number(d.amount_minor), currency: d.currency, customerId, paymentMethodId: trip.payment_method_id, metadata: { purpose: "ride_debt", debtId: d.debt_id, tripId: trip.trip_id } }, now);
    await db
      .updateTable("rider_card_debts")
      .set(ok ? { status: "paid", paid_at: now, paid_by: trip.trip_id } : { paid_by: null })
      .where("debt_id", "=", d.debt_id)
      .where("status", "=", "next_payment")
      .where("paid_by", "=", claim)
      .execute();
  }
}

/** One debt retry. Retries 1, 2, 3 at 1 h, 24 h, 72 h; after the third: the next payment. Recorded only once per try. */
export async function retryDebt(db: Db, card: StripeCardApi, debt: { debt_id: string; rider_id: string; currency: string; amount_minor: string; payment_method_id: string | null; retries: number; created_at: Date }, now: Date): Promise<"paid" | "open" | "next_payment" | "skipped"> {
  const customerId = await customerOf(db, card, debt.rider_id, now);
  const ok = debt.payment_method_id
    ? await chargeOnce(db, card, `card_debt:${debt.debt_id}:${debt.retries}`, debt.debt_id, { amountMinor: Number(debt.amount_minor), currency: debt.currency, customerId, paymentMethodId: debt.payment_method_id, metadata: { purpose: "ride_debt", debtId: debt.debt_id } }, now)
    : false;
  const retries = debt.retries + 1;
  const nextHours = DEBT_RETRY_HOURS[retries];
  const status = ok ? "paid" : nextHours === undefined ? "next_payment" : "open";
  const done = await db
    .updateTable("rider_card_debts")
    .set(ok ? { status: "paid", paid_at: now, paid_by: "retry", retries, next_retry_at: null } : { retries, status, next_retry_at: nextHours === undefined ? null : new Date(debt.created_at.getTime() + nextHours * HOUR_MS) })
    .where("debt_id", "=", debt.debt_id)
    .where("status", "=", "open")
    .where("retries", "=", debt.retries)
    .executeTakeFirst();
  return Number(done.numUpdatedRows) > 0 ? status : "skipped";
}

/** A hold that ends before its (booked) ride is placed again; the old one is cancelled once the new one is recorded. */
export async function renewHold(db: Db, card: StripeCardApi, trip: HeldTrip, now: Date): Promise<boolean> {
  if (!trip.payment_method_id || !trip.hold_expires_at) return false;
  const customerId = await customerOf(db, card, trip.rider_id, now);
  const key = `ride_hold:${trip.trip_id}:${trip.hold_expires_at.getTime()}`;
  const answer = (i: CardIntent | StoredIntentLike & { captureBefore?: Date }): OpAnswer => ({ id: i.id, ok: i.status === "requires_capture", result: { status: i.status, captureBefore: i.captureBefore?.toISOString() ?? null } });
  const op = await stripeOnce(
    db,
    { key, kind: "hold", ref: trip.trip_id },
    now,
    async () => answer(await card.hold({ amountMinor: Number(trip.hold_amount_minor), currency: trip.currency, customerId, paymentMethodId: trip.payment_method_id!, metadata: { purpose: "ride_fare", tripId: trip.trip_id, riderId: trip.rider_id, renewal: "1", op: key }, idempotencyKey: key })),
    async () => {
      const found = await card.findIntentByOp(key);
      return found ? answer(found) : null;
    },
  );
  if (op.status !== "done" || !op.stripeId) {
    if (op.stripeId) await cancelLogged(card, op.stripeId);
    return false;
  }
  const newId_ = op.stripeId;
  const until = typeof op.result["captureBefore"] === "string" ? new Date(op.result["captureBefore"]) : new Date(now.getTime() + HOLD_LIFETIME_MS);
  const taken = await db.transaction().execute(async (trx) => {
    const row = await trx.selectFrom("trips").select(["card_state", "payment_intent_id", "ended_at"]).where("trip_id", "=", trip.trip_id).forUpdate().executeTakeFirst();
    if (row?.payment_intent_id === newId_) return true; // recorded by an earlier run
    if (row?.card_state !== "held" || row.payment_intent_id !== trip.payment_intent_id || row.ended_at !== null) return false;
    await trx.updateTable("trips").set({ payment_intent_id: newId_, hold_expires_at: until }).where("trip_id", "=", trip.trip_id).execute();
    return true;
  });
  // After the commit: the hold that is no longer the trip's is cancelled (the new one when the trip moved on).
  await cancelLogged(card, taken ? trip.payment_intent_id! : newId_);
  return taken;
}

const HELD_COLUMNS = ["trip_id", "rider_id", "zone_id", "status", "currency", "fare_minor", "wallet_applied_minor", "payment_status", "payment_method_id", "ended_at", "payment_intent_id", "hold_amount_minor", "hold_expires_at", "cash_collected_minor"] as const;

/** One item of the sweep: its failure is logged by id, backed off (cardOps.noteFailure) and never stops the others. */
export async function each<T>(db: Db, now: Date, items: readonly T[], id: (item: T) => string, work: (item: T) => Promise<boolean>): Promise<number> {
  let n = 0;
  for (const item of items) {
    try {
      if (await work(item)) n++;
      await noteSuccess(db, id(item));
    } catch (error) {
      const tries = await noteFailure(db, id(item), error, now).catch(() => 0);
      console.warn(JSON.stringify({ msg: "card job: item failed; backed off", ref: id(item), tries, error: (error as Error).message.slice(0, 200) }));
    }
  }
  return n;
}

/**
 * The card sweep (one run): ended trips still held are settled, holds about to end are renewed, debts due are retried.
 * Fable deep audit C1 / H3: run with NO transaction (the timer's prepare step). Candidates are read without locks;
 * each item is its own claim (outbox row), Stripe call and short record transaction, so a failure of one item never
 * undoes another and no row lock is held while Stripe answers.
 */
export async function cardSweep(db: Db, now: Date, limit = 50): Promise<{ settled: number; renewed: number; retried: number }> {
  const card = cardFlows();
  const out = { settled: 0, renewed: 0, retried: 0 };
  if (!card) return out;
  const ended = await db.selectFrom("trips").select(HELD_COLUMNS).where("card_state", "=", "held").where("ended_at", "is not", null).where(notBackedOff(sql<string>`trips.trip_id`, now)).orderBy("ended_at").limit(limit).execute();
  out.settled = await each(db, now, ended, (t) => t.trip_id, async (trip) => (await settleTrip(db, card, trip as HeldTrip, now)) !== "skipped");
  // A live ride: a new hold a day before its hold ends. A booked ride: ONE new hold about a day before pickup, only when
  // the booking hold would not cover the ride (Fable security 2); before that its booking hold may simply run out.
  const soon = new Date(now.getTime() + RENEW_BEFORE_MS);
  const ending = await db
    .selectFrom("trips")
    .select(HELD_COLUMNS)
    .where("card_state", "=", "held")
    .where("ended_at", "is", null)
    .where(notBackedOff(sql<string>`trips.trip_id`, now))
    .where((eb) =>
      eb.or([
        eb.and([eb("kind", "=", "live"), eb("hold_expires_at", "<=", soon)]),
        eb.and([eb("kind", "=", "scheduled"), eb("scheduled_at", "<=", new Date(now.getTime() + REHOLD_BEFORE_PICKUP_MS)), eb("hold_expires_at", "<", sql<Date>`scheduled_at + interval '12 hours'`)]),
      ]),
    )
    .limit(limit)
    .execute();
  out.renewed = await each(db, now, ending, (t) => t.trip_id, (trip) => renewHold(db, card, trip as HeldTrip, now));
  // Owner rule 2026-12-14: extra holds of refused / withdrawn / expired route changes are cancelled.
  const toRelease = await db.selectFrom("trip_card_holds").select(["payment_intent_id"]).where("status", "=", "to_release").where(notBackedOff(sql<string>`trip_card_holds.payment_intent_id`, now)).orderBy("created_at").limit(limit).execute();
  await each(db, now, toRelease, (x) => x.payment_intent_id, async (x) => {
    await card.cancel(x.payment_intent_id);
    await db.updateTable("trip_card_holds").set({ status: "released" }).where("payment_intent_id", "=", x.payment_intent_id).where("status", "=", "to_release").execute();
    return true;
  });
  const due = await db.selectFrom("rider_card_debts").select(["debt_id", "rider_id", "currency", "amount_minor", "payment_method_id", "retries", "created_at"]).where("status", "=", "open").where("next_retry_at", "<=", now).where(notBackedOff(sql<string>`rider_card_debts.debt_id`, now)).orderBy("next_retry_at").limit(limit).execute();
  out.retried = await each(db, now, due, (d) => d.debt_id, async (debt) => (await retryDebt(db, card, debt, now)) !== "skipped");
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
