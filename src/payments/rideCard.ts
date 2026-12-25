import { sql } from "kysely";
import { liveDocument } from "../config/service.js";
import type { Db, Executor, Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { ApiError, badRequest } from "../http/errors.js";
import { newId } from "../ids.js";
import { moneyText, type CurrencyCode } from "../rules/money.js";
import { CARD_METHODS, cardSettingsOf, holdAmountOf, isCardMethod } from "./cardZone.js";
import { cardPays, NO_HOLD_CHARGE_MS, noHoldFrom, paidEnd, settlesWithoutHold } from "./cardPays.js";
import { CardDeclined, StripeRefused, STRIPE_CURRENCIES, chargeable, type CardIntent, type StripeApi, type StripeCardApi } from "./stripe.js";
import { claimOp, noteFailure, noteSuccess, notBackedOff, plannedOp, stripeOnce, type OpAnswer } from "./cardOps.js";
import { queueCardRefund, queueRefundOn, sendQueuedRefunds } from "./cardRefund.js";
import { alertOnce } from "./cardEvents.js";
import { giveBackLateHolds, moveRefusedToCar, tellHoldRefused } from "./reholdRefused.js";
import "./cardSchema.js";
import { adoptedMethodFits, cardAttempt, checkWalletPaymentMethod } from "./cardLimits.js";
import { contract } from "../contract/contract.js";
import { notify } from "../notifications/service.js";
import { noticeLanguage } from "../notifications/noticeLanguage.js";
import { noticeTexts } from "../notifications/noticeTexts.js";
import { checkWalletAgreement, isWalletMethod, recordWalletAgreement, tripWalletOffSessionAllowed, type WalletAgreementInput, type WalletType } from "./walletAgreement.js";
import { healCreditPaysCardDebt, payCardDebtWithCredit } from "./cardDebtWallet.js";
import { dropSmallDebt, dropSmallDebts } from "./cardDebtSmall.js";
import { dailyCardDebtTries } from "./cardDebtRetry.js";
import { cleanupPayNowIntents, nextRideTakesDebts } from "./cardDebtPay.js";

type Lang = "en" | "sv" | "fr";

/**
 * v0.18.223 (contract.json#cardPayments; CARD-APPLEPAY, owner 2026-12-14, Stripe TEST mode). Ride fares by card or
 * Apple Pay (Google Pay), next to pay in car (a ride booked by card is always paid by card: never switched to the car):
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
/** The whole Stripe client of this server copy (refund reads), or null. */
export const cardStripeApi = (): StripeApi | null => server;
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
/** contract.json#cardPayments.debtBefore0228: retries after 1 h, 24 h and 72 h. Replaced in v0.18.228 by the daily try (cardDebtRetry.ts); kept, unused (Rule 21). */
export const DEBT_RETRY_HOURS: readonly number[] = [1, 24, 72];
const HOUR_MS = 60 * 60 * 1000;

export const declined = () => new ApiError("conflict", "Your card was declined. Choose another card.", { reason: "payment_declined", httpStatus: 402 });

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
 * Fable research M1 (contract.json#cardPayments.holdShown): the zone's hold % while its card switch is on, else null
 * (card off, a cash-only country). The quote and the route-change quote name the amount held from it.
 */
export async function shownHoldPercentOf(ex: Executor, zoneId: string): Promise<number | null> {
  const doc = await liveDocument(ex, "rider_app_config", zoneId);
  const zone = await ex.selectFrom("zones").select("country").where("zone_id", "=", zoneId).executeTakeFirst();
  const settings = cardSettingsOf(doc?.document, zone?.country);
  return settings.on ? settings.holdPercent : null;
}

/** contract.json#cardPayments.holdShown: 409 card_hold_changed, details exactly cardHold:<amountMinor> (the real hold). */
export const holdChanged = (expectedMinor: number) =>
  new ApiError("conflict", "The amount held on your card changed. Check it and confirm again.", { reason: "card_hold_changed", details: [`cardHold:${expectedMinor}`] });

/** A hold placed at Stripe and not yet recorded on the trip (Fable 2 M10: placed with no transaction open where it can). */
/**
 * P1 step 8(b) (Fable B7): the card behind a hold as stored on the trip: the brand in lower case as Stripe gives it
 * (max 32 characters), the last 4 digits only when they are 4 digits (never a wallet's dynamic_last4). Else none.
 */
export type ShownCard = { brand: string; last4: string };
export function shownCardOf(raw: { brand?: string | null; last4?: string | null } | null | undefined): ShownCard | undefined {
  const brand = String(raw?.brand ?? "").trim().toLowerCase().slice(0, 32);
  const last4 = String(raw?.last4 ?? "");
  return brand && /^[0-9]{4}$/.test(last4) ? { brand, last4 } : undefined;
}

export type PlacedHold = { intentId: string; paymentMethodId: string; holdMinor: number; holdEnd: Date; /** P1 step 8(b): the card behind the hold (read at hold time, no transaction open); stored on the trip with it. */ card?: ShownCard; /** v0.18.226 P1 step 6: a wallet hold whose agreement was checked; recorded with the hold. */ walletAgreement?: { riderId: string; wallet: WalletType; /** Fable W1: the zone the route resolved the text for. */ zoneId: string; /** Fable W2: the booking clock. */ at: Date } };
type HoldInput = { tripId: string | null; riderId: string; zoneId: string; method: string; paymentMethodId: string | null; currency: string; amountMinor: number; idempotencyKey?: string; quoteId?: string; /** Fable security M3: a switch adopts only a 3-D Secure hold that names this trip. */ bindToTrip?: boolean; /** v0.18.226 cardTestingLimits: which attempt this is (counting source; a re-confirm is never blocked). */ attempt?: "hold" | "switch" | "reconfirm"; /** v0.18.226 P1 step 6: the rider's wallet agreement (apple_pay / google_pay). */ walletAgreement?: WalletAgreementInput };

/**
 * The Stripe step of a ride hold (contract.json#cardPayments.hold): checks, then a manual-capture PaymentIntent of
 * price + zone %. A refused card throws 402 payment_declined, 3-D Secure 402 payment_action_required. Returns null when
 * the card pays nothing (the wallet pays it all) or the method is not a card method.
 */
export async function placeCardHold(ex: Executor, trip: HoldInput, now: Date, pool: Db): Promise<PlacedHold | null> {
  if (!isCardMethod(trip.method)) return null;
  const card = cardFlows();
  if (!card) throw new ApiError("unavailable", "Card payment is not available now.", { reason: "payments_unavailable" });
  if (!STRIPE_CURRENCIES.has(trip.currency)) throw badRequest("This payment method cannot be used. Choose another one.", "payment_method_not_available");
  if (!trip.paymentMethodId) throw badRequest("Choose a card first.", "payment_method_required");
  // Fable L 2026-12-23 (money + privacy): "card" is one of HER saved cards even when nothing is held (the wallet pays it
  // all, or the card part is under Stripe's smallest charge): never another rider's card or a made-up id. A finished bank
  // check (pi_) is checked where it is adopted (adoptedMethodFits).
  if (trip.method === "card" && !trip.paymentMethodId.startsWith("pi_")) {
    const own = await ex.selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", trip.paymentMethodId).where("rider_id", "=", trip.riderId).where("removed_at", "is", null).executeTakeFirst();
    if (!own) throw badRequest("This card is not one of your saved cards.", "card_not_found");
  }
  const holdMinor = holdAmountOf(Math.max(0, trip.amountMinor), await holdPercentOf(ex, trip.zoneId));
  // Fable L leftover: a "pi_" id names a finished bank check, which exists only for a hold; with nothing to hold there
  // is none to adopt, so it is never written as the ride's card.
  if (trip.paymentMethodId.startsWith("pi_") && (holdMinor <= 0 || !chargeable(trip.amountMinor, trip.currency))) {
    throw badRequest("This card is not one of your saved cards.", "card_not_found");
  }
  if (holdMinor <= 0) return null; // the wallet pays it all: nothing to hold
  // Payment audit 10: a card part under Stripe's smallest charge is never sent (Stripe would refuse it, and the rider would
  // read "declined" and be counted for the card block). Nothing is held; at the end Movera carries it (cardDebtSmall.ts).
  if (!chargeable(trip.amountMinor, trip.currency)) return null;
  // v0.18.226 (contract.json#cardPayments.cardTestingLimits; Fable step 1 M1 / M2): the attempt is reserved on the POOL
  // before any Stripe call (a blocked rider or one at the limit gets 429; a same-card re-confirm is never blocked, only
  // counted); a refusal is counted there too, never in `ex` (a booking transaction that rolls back would lose it).
  const attempt = trip.attempt ?? "hold";
  const pmId = trip.paymentMethodId;
  return cardAttempt(pool, trip.riderId, attempt, now, attempt !== "reconfirm", async (ctx) => {
    let intent: CardIntent;
    let paymentMethodId = pmId;
    let shown: ShownCard | undefined;
    if (pmId.startsWith("pi_")) {
      // Fable 2026-12-14 (1, 3-D Secure): the second POST /trips after the rider finished the bank's check in Stripe's
      // sheet names the hold the first one made (402 payment_action_required). It must be this rider's, held, and cover
      // the hold of THIS price; it is adopted, never placed twice. v0.18.226: a refused adoption counts (source adopt).
      ctx.source = "adopt";
      const held = await card.retrieveIntent(pmId).catch((e: unknown) => {
        throw e instanceof StripeRefused ? declined() : e; // Stripe does not know this payment: refused like any other wrong one
      });
      if (held.metadata["riderId"] !== trip.riderId || held.metadata["purpose"] !== "ride_fare" || held.status !== "requires_capture" || held.amountMinor < holdMinor || held.currency !== trip.currency || !held.paymentMethodId) throw declined();
      // Fable security M3: a switch's hold (it names its trip) is adopted only for that trip.
      if (trip.bindToTrip && (!trip.tripId || held.metadata["tripId"] !== trip.tripId)) throw declined();
      // v0.18.226 walletBinding: the adopted hold's payment method fits the ride's method (card: her rider_cards; wallet: its type).
      if (!(await adoptedMethodFits(ex, card, { riderId: trip.riderId, method: trip.method, paymentMethodId: held.paymentMethodId }))) throw declined();
      const taken = await ex.selectFrom("trips").select(["trip_id", "rider_id"]).where("payment_intent_id", "=", held.id).executeTakeFirst();
      if (taken) {
        // Fable step 1 S2: her own booking sent twice (the hold already on HER trip) is answered, never counted.
        if (taken.rider_id === trip.riderId) ctx.noCount = true;
        throw declined();
      }
      intent = held;
      paymentMethodId = held.paymentMethodId;
      // P1 step 8(b): the adopted hold's card (a saved card: her row; a wallet: one Stripe read; a failed read shows none).
      shown = trip.method === "card"
        ? shownCardOf(await ex.selectFrom("rider_cards").select(["brand", "last4"]).where("payment_method_id", "=", paymentMethodId).where("rider_id", "=", trip.riderId).executeTakeFirst())
        : shownCardOf(await card.paymentMethod(paymentMethodId).catch(() => null));
    } else {
      if (trip.method === "card") {
        const saved = await ex.selectFrom("rider_cards").select(["payment_method_id", "brand", "last4"]).where("payment_method_id", "=", pmId).where("rider_id", "=", trip.riderId).where("removed_at", "is", null).executeTakeFirst();
        if (!saved) throw badRequest("This card is not one of your saved cards.", "card_not_found");
        shown = shownCardOf(saved);
      }
      const customerId = await customerOf(ex, card, trip.riderId, now);
      // v0.18.226 walletBinding: an apple_pay / google_pay pm_ is that wallet type and not another customer's.
      // v0.18.226 P1 step 6 (cardPayments.walletAgreement): and the rider accepted the current agreement (nothing held without).
      if (trip.method !== "card") checkWalletAgreement(trip.method, trip.walletAgreement);
      if (trip.method !== "card") shown = shownCardOf(await checkWalletPaymentMethod(card, { method: trip.method, paymentMethodId: pmId, customerId }, ctx));
      try {
        intent = await card.hold({ amountMinor: holdMinor, currency: trip.currency, customerId, paymentMethodId: pmId, metadata: { purpose: "ride_fare", ...(trip.tripId ? { tripId: trip.tripId } : {}), ...(trip.quoteId ? { quoteId: trip.quoteId } : {}), riderId: trip.riderId }, idempotencyKey: trip.idempotencyKey ?? `ride_hold:${trip.tripId ?? `quote:${trip.quoteId}`}` });
      } catch (e) {
        // Fable round 3 (E): Stripe refusing the hold request itself (HTTP 400, e.g. a payment method it cannot use) is a
        // refusal for the rider (402 payment_declined, choose another card), never 503 payments_unavailable.
        if (e instanceof CardDeclined || e instanceof StripeRefused) throw declined();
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
    return { intentId: intent.id, paymentMethodId, holdMinor, holdEnd: holdEndOf(intent, now), ...(shown ? { card: shown } : {}), ...(isWalletMethod(trip.method) && trip.walletAgreement?.accepted === true ? { walletAgreement: { riderId: trip.riderId, wallet: trip.method, zoneId: trip.zoneId, at: now } } : {}) };
  });
}

/** Records a placed hold on its trip (in the caller's transaction; the trip row is locked or just inserted there). */
export async function recordCardHold(trx: Trx, tripId: string, placed: PlacedHold): Promise<void> {
  // Fable money fix 3: trips_payment_intent_once (0172) keeps one trip per hold; a second booking racing for the same
  // 3-D Secure hold is declined (a savepoint keeps the booking transaction usable for that answer).
  await sql`SAVEPOINT card_hold_claim`.execute(trx);
  try {
    await trx
      .updateTable("trips")
      .set({ payment_intent_id: placed.intentId, payment_method_id: placed.paymentMethodId, hold_amount_minor: placed.holdMinor, hold_expires_at: placed.holdEnd, card_state: "held", payment_status: "authorized", payment_card_brand: placed.card?.brand ?? null, payment_card_last4: placed.card?.last4 ?? null }) // P1 step 8(b) B8: only with a recorded hold
      .where("trip_id", "=", tripId)
      .execute();
    await sql`RELEASE SAVEPOINT card_hold_claim`.execute(trx);
  } catch (error) {
    await sql`ROLLBACK TO SAVEPOINT card_hold_claim`.execute(trx);
    if ((error as { constraint?: string }).constraint === "trips_payment_intent_once") throw declined();
    throw error;
  }
  // v0.18.226 P1 step 6 (cardPayments.walletAgreement): the agreement is stored in the booking's / switch's transaction
  // (a rollback leaves no row); never for a card.
  if (placed.walletAgreement) {
    // Fable W1/W2: ONE language resolution with the route (hers, else the zone's country, else en) and the caller's clock.
    const lang = await noticeLanguage(trx, { actor: "rider", id: placed.walletAgreement.riderId }, placed.walletAgreement.zoneId);
    await recordWalletAgreement(trx, { riderId: placed.walletAgreement.riderId, wallet: placed.walletAgreement.wallet, lang, tripId }, placed.walletAgreement.at);
  }
}

/**
 * P1 step 8(b) (Fable B1/B2): the card shown for a ride on the receipt and the invoice: the card stored on the trip at
 * hold time ({ wallet } for Apple Pay / Google Pay); an older trip without it falls back as before (a saved card's row;
 * a wallet shows none; only the ride's own rider's card, Fable L 2026-12-23). Rider and invoice only: never sent to the driver (B5).
 */
export async function tripCardShown(ex: Executor, trip: { rider_id: string; payment_method: string; payment_method_id: string | null; payment_card_brand?: string | null; payment_card_last4?: string | null }): Promise<{ wallet?: WalletType; brand: string; last4: string } | undefined> {
  if (!isCardMethod(trip.payment_method)) return undefined;
  const stored = shownCardOf({ brand: trip.payment_card_brand, last4: trip.payment_card_last4 });
  if (stored) return trip.payment_method === "card" ? stored : { wallet: trip.payment_method as WalletType, ...stored };
  if (trip.payment_method !== "card" || !trip.payment_method_id) return undefined;
  const row = (await sql<{ brand: string; last4: string }>`SELECT brand, last4 FROM rider_cards WHERE payment_method_id = ${trip.payment_method_id} AND rider_id = ${trip.rider_id}`.execute(ex)).rows[0];
  return row ? { brand: row.brand, last4: row.last4 } : undefined;
}

/**
 * POST /trips (contract.json#cardPayments.hold): the hold on a card / Apple Pay trip just inserted in this transaction.
 * amountMinor = what the card pays (the fare less the wallet part). A refused card throws 402 payment_declined, so the
 * booking rolls back and nothing is booked.
 */
/** pool: the server pool, for the card attempt count (Fable step 1 M2: a refusal here rolls the booking back, never the count). */
export async function cardHoldAtBooking(trx: Trx, trip: HoldInput & { tripId: string }, now: Date, prepared: PlacedHold | null | undefined, pool: Db): Promise<string | null> {
  // Fable final review (SHOULD, M10): POST /trips places the hold BEFORE its transaction (prepared, prepareBookingHold);
  // here it is only recorded when it covers this booking's hold. Without one (another caller), or when the wallet part
  // moved in between so it no longer covers it, the hold is placed here as before.
  if (prepared !== undefined && isCardMethod(trip.method)) {
    const need = holdAmountOf(Math.max(0, trip.amountMinor), await holdPercentOf(trx, trip.zoneId));
    if (need <= 0 || !chargeable(trip.amountMinor, trip.currency)) return null;
    if (prepared && prepared.holdMinor >= need) {
      await recordCardHold(trx, trip.tripId, prepared);
      return prepared.intentId;
    }
  }
  const placed = await placeCardHold(trx, trip, now, pool);
  if (!placed) return null;
  await recordCardHold(trx, trip.tripId, placed);
  return placed.intentId;
}

/**
 * Payment audit 7 + Fable 1 (2026-12-22): what really happened to a hold whose capture Stripe refused. The PaymentIntent is
 * read once, before the card is charged another way. Returns what the card paid on it.
 *   - succeeded: captured outside the server (e.g. by hand in Stripe's dashboard). Stripe's amount counts as taken and is
 *     written on the capture step; an alert. The rest is charged as usual, more than due goes back to the card.
 *   - canceled (or unknown to Stripe): cancelled outside the server: nothing taken, never cancelled again; an alert.
 *   - still held: given back, so the rider never has the hold and the charge at once.
 *   - no answer: this end stops here, nothing cancelled and nothing charged; the job tries the whole end again (each()).
 * The step keeps `outcome`, so a later run never takes our own cancel for somebody else's.
 * L-HOLD-PAST-END: also for a hold past the end the server knows (5 days are assumed when Stripe names none), before the
 * whole price is charged: `ended`, nothing was asked of it, so a hold that is gone by itself is no alert.
 */
async function afterRefusedCapture(db: Db, card: StripeCardApi, trip: HeldTrip, key: string, hold: { intentId: string; planned: number; held: number; until: Date; ended?: boolean; /** past its end: what is due from it */ want?: number }, now: Date): Promise<number> {
  const step = await db.selectFrom("card_ops").select("result").where("op_key", "=", key).executeTakeFirst();
  const outcome = (step?.result as { outcome?: string } | null)?.outcome;
  if (outcome === "gone") return 0;
  const seen = await card.retrieveIntent(hold.intentId).catch((e: unknown) => {
    if (e instanceof StripeRefused) return null; // Stripe does not know it: nothing is held or taken
    throw e;
  });
  const tell = (what: string, detail: string) => alertOnce(db, `hold_outside:${hold.intentId}`, { zoneId: trip.zone_id, tripId: trip.trip_id, title: `A hold was ${what} outside the server`, detail }, now);
  const mark = (o: string) => db.updateTable("card_ops").set({ result: JSON.stringify({ outcome: o }) }).where("op_key", "=", key).execute();
  if (seen?.status === "succeeded") {
    if (seen.amountReceivedMinor === undefined) throw new Error(`stripe did not say what was taken on ${hold.intentId}`);
    const received = seen.amountReceivedMinor;
    if (hold.ended) await claimOp(db, { key, kind: "capture", ref: trip.trip_id, payload: { paymentIntentId: hold.intentId, amountMinor: received } }, now);
    await tell("captured", `${trip.trip_id}: ours ${hold.planned}, at Stripe ${received} ${trip.currency}`);
    await db.updateTable("card_ops").set({ status: "done", stripe_id: hold.intentId, payload: JSON.stringify({ paymentIntentId: hold.intentId, amountMinor: received }), result: JSON.stringify({ outcome: "captured_outside" }), done_at: now }).where("op_key", "=", key).execute();
    return received;
  }
  // Leading session 2026-12-23 14:16: a hold past its assumed end that is still good at Stripe is taken, never given
  // back and charged anew; only when Stripe refuses the capture is it given back (below) and the price charged.
  if (hold.ended && (hold.want ?? 0) > 0 && seen?.status === "requires_capture" && outcome !== "giving_back") {
    const amount = Math.min(hold.want!, seen.amountMinor);
    const op = await captureOnce(db, card, key, trip.trip_id, { paymentIntentId: hold.intentId, amountMinor: amount }, now);
    if (op.status === "done") return amount;
  }
  if (seen === null || seen.status === "canceled") {
    if (outcome !== "giving_back" && !hold.ended) await tell("cancelled", `${trip.trip_id}: ${hold.held} ${trip.currency} was held`);
    await mark("gone");
    return 0;
  }
  await mark("giving_back");
  await cancelOrQueue(db, card, trip.trip_id, hold.intentId, Math.max(1, hold.held), hold.until, now);
  await mark("gone");
  return 0;
}

/** SHOULD (retry failed hold cancels): a hold of a trip whose cancel fails goes to the job's release queue (retried). */
export async function cancelOrQueue(db: Executor, card: StripeCardApi, tripId: string, intentId: string, amountMinor: number, until: Date, now: Date): Promise<void> {
  try {
    await card.cancel(intentId);
  } catch {
    console.warn(JSON.stringify({ msg: "stripe: hold cancel failed; queued for the card job", paymentIntentId: intentId }));
    await db.insertInto("trip_card_holds").values({ payment_intent_id: intentId, trip_id: tripId, change_id: "release", amount_minor: Math.max(1, amountMinor), hold_expires_at: until, status: "to_release", created_at: now }).onConflict((oc) => oc.column("payment_intent_id").doUpdateSet({ status: "to_release" })).execute();
  }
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
    // Fable security M11: another environment's hold (a test server on the same Stripe account) is never touched.
    if (server?.envTag && h.metadata["env"] !== server.envTag) continue;
    const trip = h.metadata["purpose"] === "ride_fare"
      ? await ex.selectFrom("trips").select("trip_id").where("payment_intent_id", "=", h.id).executeTakeFirst()
      : await ex.selectFrom("trip_card_holds").select("trip_id").where("payment_intent_id", "=", h.id).executeTakeFirst();
    if (trip) continue;
    await cancelLogged(card, h.id);
    // Fable 3b (c): the outbox row of that hold (left pending while the rider's bank check was open) is closed too.
    const op = h.metadata["op"];
    await ex
      .updateTable("card_ops")
      .set({ status: "declined", result: JSON.stringify({ orphanCancelled: h.id }), done_at: now })
      .where("status", "=", "pending")
      .where((eb) => (op ? eb.or([eb("stripe_id", "=", h.id), eb("op_key", "=", op)]) : eb("stripe_id", "=", h.id)))
      .execute();
    cancelled++;
  }
  return cancelled;
}

type HeldTrip = Pick<TripRow, "trip_id" | "rider_id" | "zone_id" | "status" | "currency" | "fare_minor" | "wallet_applied_minor" | "fare_lines" | "payment_status" | "payment_method_id" | "ended_at"> & {
  refunded_minor?: string | number | null;
  payment_intent_id: string | null;
  hold_amount_minor: string | null;
  hold_expires_at: Date | null;
};

/** What the card owes at the end: what the card pays of the price (cardPays) on a paid end (complete, fee, early end), else 0. */
export const cardDueOf = (trip: Pick<HeldTrip, "status" | "payment_status" | "fare_minor" | "wallet_applied_minor" | "fare_lines">): number =>
  paidEnd(trip) ? cardPays(trip) : 0;

/**
 * contract.json#debtWallet.endOfRide (v0.18.228, W1): the card debt of a ride, tries 0 and no retry time. The one
 * end-of-ride charge is not a try (no rider_card_debt_tries row); the daily job (debtWallet.dailyRetry) owns the timing.
 */
async function openDebt(trx: Trx, trip: HeldTrip, amountMinor: number, now: Date): Promise<void> {
  const debtId = newId("cdb", now.getTime());
  // Owner 2026-12-25: a wallet ride's debt is never tried by the daily job, so it is not "open" (the app would promise a try
  // tomorrow, contract debtWallet.stateTexts): next_payment with no stop reason shows the amount and Pay now only.
  const status = (await tripWalletOffSessionAllowed(trx, trip.trip_id)) ? "open" : "next_payment";
  await trx
    .insertInto("rider_card_debts")
    .values({ debt_id: debtId, rider_id: trip.rider_id, trip_id: trip.trip_id, currency: trip.currency, amount_minor: amountMinor, payment_method_id: trip.payment_method_id, retries: 0, next_retry_at: null, status, created_at: now, paid_at: null })
    .onConflict((oc) => oc.column("trip_id").doNothing())
    .execute();
  await dropSmallDebt(trx, debtId, now); // owner 2026-12-22: under Stripe's smallest charge Movera carries it
}

/** The answer of an off-session charge as the outbox records it (succeeded = paid; anything else = refused). */
const chargeAnswer = (i: CardIntent | StoredIntentLike): OpAnswer => ({ id: i.id, ok: i.status === "succeeded", result: { availableOn: (i as CardIntent).availableOn?.toISOString() ?? null } });
/** Stripe's usual card settlement (funds available) when a charge does not say: 7 days. */
export const SETTLE_FALLBACK_MS = 7 * 24 * 60 * 60 * 1000;
type StoredIntentLike = { id: string; status: string };

/** Off-session charge through the outbox (contract.json#cardPayments; Fable deep audit C1). */
type ChargeInput = Omit<Parameters<StripeCardApi["charge"]>[0], "idempotencyKey">;
/**
 * Fable 2 B1: the charge's input is stored with its key (card_ops.payload) the first time; every later run sends the
 * STORED input under that key, so one key is always one amount.
 */
async function chargeOnceOp(db: Db, card: StripeCardApi, key: string, ref: string, input: ChargeInput, now: Date) {
  return stripeOnce<ChargeInput>(
    db,
    { key, kind: "charge", ref, payload: input },
    now,
    async (p) => chargeAnswer(await card.charge({ ...p, metadata: { ...p.metadata, op: key }, idempotencyKey: key })),
    async () => {
      const found = await card.findIntentByOp(key);
      return found ? chargeAnswer(found) : null;
    },
  );
}

/** A capture through the outbox, its amount stored with its key (Fable 2 B1): a rerun captures the same amount. */
async function captureOnce(db: Db, card: StripeCardApi, key: string, ref: string, input: { paymentIntentId: string; amountMinor: number }, now: Date) {
  return stripeOnce<{ paymentIntentId: string; amountMinor: number }>(
    db,
    { key, kind: "capture", ref, payload: input },
    now,
    async (p) => {
      const c = await card.capture({ paymentIntentId: p.paymentIntentId, amountMinor: p.amountMinor, idempotencyKey: key });
      return { id: c.id, ok: c.status === "succeeded", result: { availableOn: c.availableOn?.toISOString() ?? null } };
    },
    async () => {
      const i = await card.retrieveIntent(input.paymentIntentId).catch((e: unknown) => {
        if (e instanceof StripeRefused) return null; // Stripe does not know it: nothing can be captured
        throw e;
      });
      if (i === null) return { id: input.paymentIntentId, ok: false };
      return i.status === "succeeded" ? { id: i.id, ok: true } : i.status === "canceled" ? { id: i.id, ok: false } : null;
    },
  );
}

/**
 * contract.json#cardPayments.capture: one ended trip whose card is still held. Final ≤ hold: capture final, the rest is
 * released. Final > hold: capture the hold, charge the difference off-session; refused = debt. 0 (free cancel): the
 * hold is cancelled. A capture Stripe refuses (an expired hold) is charged off-session instead.
 * Fable deep audit C1 / H3: every Stripe call goes through the outbox with no transaction open; the trip is then locked
 * in one short transaction, checked to be still this hold, and the result recorded.
 * Fable 2 B1 (a rerun of this step charged an added stop twice): a rerun counts what is already taken (captured extra
 * holds, done captures and off-session charges, by their STORED amounts), resends a pending op with its stored amount
 * and key, never charges again after a refusal, and a new off-session charge has its own key per amount
 * (ride_extra:<trip>:<amount>). Fable 2 M1: a refund made while the card was held lowers what is taken.
 */
export async function settleTrip(db: Db, card: StripeCardApi, trip: HeldTrip, now: Date): Promise<"captured" | "released" | "debt" | "skipped"> {
  // Null = nothing was held (settlesWithoutHold): the whole card part is charged off-session below.
  const intentId = trip.payment_intent_id;
  // A hold past its deadline (or cancelled by Stripe) captures nothing: the whole price is charged off-session.
  const holdGone = trip.hold_expires_at !== null && trip.hold_expires_at.getTime() <= now.getTime();
  const hold = holdGone ? 0 : Number(trip.hold_amount_minor ?? 0);
  const dueOf = (refunded: number) => Math.max(0, cardDueOf(trip) - refunded);
  let due = dueOf(Number(trip.refunded_minor ?? 0));
  // L-HOLD-REFUND-RACE (F14): the ride was read with no lock; a refund may have landed since. The refund is read again
  // before each capture or charge (no lock held at Stripe), so a refund that is already there lowers what is taken. One
  // that lands during the Stripe call itself is still taken and queued back by record() below.
  const dueAgain = async () => {
    const fresh = await db.selectFrom("trips").select(["status", "payment_status", "fare_minor", "wallet_applied_minor", "fare_lines", "refunded_minor"]).where("trip_id", "=", trip.trip_id).executeTakeFirst();
    if (fresh) due = Math.min(due, Math.max(0, cardDueOf(fresh) - Number(fresh.refunded_minor ?? 0)));
    return due;
  };
  // Deep audit H2 (settled funds): the latest moment the ride's card money is available in Movera's balance. Unknown
  // (Stripe did not say) = SETTLE_FALLBACK_MS after now, so the driver's share is never sent before it is there.
  let availableOn: Date | null = null;
  const seen = (op: { result: Record<string, unknown> }) => {
    const at = typeof op.result["availableOn"] === "string" ? new Date(op.result["availableOn"]) : new Date(now.getTime() + SETTLE_FALLBACK_MS);
    if (!availableOn || at > availableOn) availableOn = at;
  };
  const record = (captured: number) =>
    db.transaction().execute(async (trx) => {
      const row = await trx.selectFrom("trips").select(["card_state", "payment_intent_id", "refunded_minor", "status", "payment_status", "fare_minor", "wallet_applied_minor", "fare_lines"]).where("trip_id", "=", trip.trip_id).forUpdate().executeTakeFirst();
      if (!row || (row.card_state ?? null) !== (intentId ? "held" : null) || (row.payment_intent_id ?? null) !== intentId) return "skipped" as const;
      // A refund, a reversed no-show (fare 0) or any change recorded while this run was at Stripe: the due is read again
      // under the lock; what was taken above it goes back (queued, M1).
      const dueNow = Math.max(0, cardDueOf(row) - Number(row.refunded_minor ?? 0));
      const state = captured <= 0 && dueNow <= 0 ? "released" : captured < dueNow ? "debt" : "captured";
      // FOLLOWING-A-PLAN point 5 (B2): authorized only while the card is held (PaymentStatus); a hold given back with
      // nothing taken leaves no payment word, as after decision 122's move to pay in the car.
      const word = state === "released" && row.payment_status === "authorized" ? { payment_status: null } : {};
      await trx.updateTable("trips").set({ card_state: state, card_captured_minor: captured, card_available_on: captured > 0 ? availableOn : null, ...word }).where("trip_id", "=", trip.trip_id).execute();
      if (state === "debt") await openDebt(trx, trip, dueNow - captured, now);
      if (captured > dueNow) await queueCardRefund(trx, trip.trip_id, captured - dueNow, now);
      return state;
    });
  // Owner rule 2026-12-14: the extra holds of route changes (oldest first), captured after the first hold. Captured
  // ones count (a rerun), held ones may still be taken.
  const extras = await db.selectFrom("trip_card_holds").selectAll().where("trip_id", "=", trip.trip_id).where("status", "in", ["held", "captured"]).orderBy("created_at").execute();
  // SHOULD (retry failed hold cancels): an unused extra hold goes to the job's release queue (to_release), which
  // cancels it and retries with back-off when Stripe fails; it is never marked released after a failed cancel.
  const releaseExtra = async (x: (typeof extras)[number]) => {
    await db.updateTable("trip_card_holds").set({ status: "to_release" }).where("payment_intent_id", "=", x.payment_intent_id).where("status", "=", "held").execute();
  };
  let captured = 0;
  const mainKey = `ride_capture:${trip.trip_id}`;
  const mainPlan = await plannedOp(db, mainKey);
  // Payment audit 7: a capture under Stripe's smallest charge is not sent: the hold is given back and Movera carries the
  // small part (cardDebtSmall.ts). A capture planned before this rule still goes on, and is given back if refused.
  const worth = (amount: number) => (chargeable(amount, trip.currency) ? amount : 0);
  if (!mainPlan) await dueAgain();
  const take = mainPlan ? (mainPlan.amountMinor ?? Math.min(due, hold)) : worth(Math.min(due, hold));
  if (take > 0 && intentId) {
    const op = await captureOnce(db, card, mainKey, trip.trip_id, { paymentIntentId: intentId, amountMinor: take }, now);
    if (op.status === "done") {
      captured = take;
      seen(op);
    } else {
      captured = await afterRefusedCapture(db, card, trip, mainKey, { intentId, planned: take, held: hold || take, until: trip.hold_expires_at ?? now }, now);
      if (captured > 0) seen({ result: {} });
    }
  } else if (!holdGone && intentId) await cancelOrQueue(db, card, trip.trip_id, intentId, Number(trip.hold_amount_minor ?? 1), trip.hold_expires_at ?? now, now);
  else if (intentId) {
    captured = await afterRefusedCapture(db, card, trip, mainKey, { intentId, planned: 0, held: Number(trip.hold_amount_minor ?? 1), until: trip.hold_expires_at ?? now, ended: true, want: worth(Math.min(due, Number(trip.hold_amount_minor ?? 0))) }, now);
    if (captured > 0) seen({ result: {} });
  }
  for (const x of extras) {
    if (x.status === "captured") {
      captured += Number(x.captured_minor);
      continue;
    }
    const key = `ride_capture:${trip.trip_id}:${x.payment_intent_id}`;
    const plan = await plannedOp(db, key);
    if (!plan) await dueAgain();
    const left = due - captured;
    const past = !plan && x.hold_expires_at.getTime() <= now.getTime();
    if (!plan && !past && worth(Math.min(left, Number(x.amount_minor))) <= 0) {
      await releaseExtra(x);
      continue;
    }
    const amount = past ? 0 : (plan?.amountMinor ?? Math.min(left, Number(x.amount_minor)));
    const op = past ? null : await captureOnce(db, card, key, trip.trip_id, { paymentIntentId: x.payment_intent_id, amountMinor: amount }, now);
    if (op?.status === "done") {
      captured += amount;
      seen(op);
      await db.updateTable("trip_card_holds").set({ status: "captured", captured_minor: amount }).where("payment_intent_id", "=", x.payment_intent_id).where("status", "=", "held").execute();
    } else {
      const received = await afterRefusedCapture(db, card, trip, key, { intentId: x.payment_intent_id, planned: amount, held: Number(x.amount_minor), until: x.hold_expires_at, ended: past, want: past ? worth(Math.min(left, Number(x.amount_minor))) : 0 }, now);
      captured += received;
      if (received > 0) seen({ result: {} });
      // A cancel that failed has already put it back in the release queue (to_release): only a still held row is closed.
      await db.updateTable("trip_card_holds").set(received > 0 ? { status: "captured", captured_minor: received } : { status: "released" }).where("payment_intent_id", "=", x.payment_intent_id).where("status", "=", "held").execute();
    }
  }
  // Off-session charges already planned for this trip: done ones count, pending ones are sent again (same key, same
  // stored amount), a refused one means no new charge (the rest becomes the card debt).
  const earlier = await db.selectFrom("card_ops").select(["op_key", "status"]).where("ref_id", "=", trip.trip_id).where("kind", "=", "charge").where("op_key", "like", `ride_extra:${trip.trip_id}%`).orderBy("created_at").execute();
  let refused = false;
  const customerId = await customerOf(db, card, trip.rider_id, now);
  for (const e of earlier) {
    const plan = (await plannedOp(db, e.op_key))!;
    const amount = plan.amountMinor ?? Math.max(0, due - captured);
    const op = plan.status === "pending" && trip.payment_method_id ? await chargeOnceOp(db, card, e.op_key, trip.trip_id, { amountMinor: amount, currency: trip.currency, customerId, paymentMethodId: trip.payment_method_id, metadata: { purpose: "ride_extra", tripId: trip.trip_id } }, now) : plan;
    if (op.status === "done") {
      captured += amount;
      seen(op);
    } else if (op.status === "declined") refused = true;
  }
  const rest = (await dueAgain()) - captured;
  // A rest under Stripe's smallest charge is never sent (cardDebtSmall.ts: Movera carries it).
  if (chargeable(rest, trip.currency) && !refused && trip.payment_method_id && (await tripWalletOffSessionAllowed(db, trip.trip_id))) {
    const extra = await chargeOnceOp(db, card, `ride_extra:${trip.trip_id}:${rest}`, trip.trip_id, { amountMinor: rest, currency: trip.currency, customerId, paymentMethodId: trip.payment_method_id, metadata: { purpose: "ride_extra", tripId: trip.trip_id } }, now);
    if (extra.status === "done") {
      captured += rest;
      seen(extra);
    }
  }
  const state = await record(captured);
  // v0.18.228 (debtWallet.creditPaysDebt, W3): Movera credit pays the new debt, in its own short transaction (never under the trip lock).
  if (state === "debt") await payCardDebtWithCredit(db, trip.rider_id, trip.currency, now);
  // contract.json#cardPayments.debt: an old card debt past its retries is taken with this next card payment.
  // v0.18.228 (debtWallet.nextRide, W2): the next in-app ride takes the debts as their own charges (cardDebtPay.ts).
  if (state === "captured" && captured > 0) await nextRideTakesDebts(db, card, trip, now);
  return state;
}

/** A debt claim is a lease (SHOULD, stuck claims): claim:<trip>:<until ms>; a claim past its time may be taken over. */
export const DEBT_CLAIM_MS = 10 * 60 * 1000;
/**
 * Debts past their retries, charged with this trip's card payment. Each debt is claimed first (paid_by =
 * claim:<trip>:<until>, one short write), so two trips never charge the same debt at once; a refused charge gives the
 * claim back. A claim left by a run that died is taken over after its time, and the charge keeps the FIRST claimer's
 * key (card_debt:<debt>:next:<first trip>), so the outbox sends that one charge, never a second one beside it.
 */
/** Replaced in v0.18.228 by nextRideTakesDebts (cardDebtPay.ts); kept, unused (Rule 21). */
export async function chargeNextPaymentDebts(db: Db, card: StripeCardApi, trip: HeldTrip, customerId: string, now: Date): Promise<void> {
  if (!trip.payment_method_id) return;
  const claimFor = (keyTrip: string) => `claim:${trip.trip_id}:${now.getTime() + DEBT_CLAIM_MS}:${keyTrip}`;
  const open = await db.selectFrom("rider_card_debts").select(["debt_id", "paid_by"]).where("rider_id", "=", trip.rider_id).where("currency", "=", trip.currency).where("status", "=", "next_payment").execute();
  for (const d0 of open) {
    const old = d0.paid_by?.startsWith("claim:") ? d0.paid_by.split(":") : null;
    if (old && old[1] !== trip.trip_id && Number(old[2] ?? 0) > now.getTime()) continue; // another run holds it now
    // Fable final review (SHOULD): the charge key is the FIRST claimer's, carried in every later claim (4th part), so a
    // debt taken over twice (A dies, B takes over and dies, C takes over) is still charged under A's one key.
    const keyTrip = old ? (old[3] ?? old[1]!) : trip.trip_id;
    const claim = claimFor(keyTrip);
    const got = await db
      .updateTable("rider_card_debts")
      .set({ paid_by: claim })
      .where("debt_id", "=", d0.debt_id)
      .where("status", "=", "next_payment")
      .where((eb) => (d0.paid_by === null ? eb("paid_by", "is", null) : eb("paid_by", "=", d0.paid_by)))
      .returning(["debt_id", "amount_minor", "currency"])
      .executeTakeFirst();
    if (!got) continue;
    const key = `card_debt:${got.debt_id}:next:${keyTrip}`;
    const op = await chargeOnceOp(db, card, key, got.debt_id, { amountMinor: Number(got.amount_minor), currency: got.currency, customerId, paymentMethodId: trip.payment_method_id, metadata: { purpose: "ride_debt", debtId: got.debt_id, tripId: keyTrip } }, now);
    const charged = (await plannedOp(db, key))?.amountMinor ?? Number(got.amount_minor);
    if (op.status === "done") await debtCharged(db, got.debt_id, charged, op.stripeId, trip.trip_id, now);
    else await db.updateTable("rider_card_debts").set({ paid_by: null }).where("debt_id", "=", got.debt_id).where("paid_by", "=", claim).execute();
  }
}

/**
 * A charge of a card debt went through: the debt is paid. Fable 2 M1 (a refund stops the debt): if a refund lowered or
 * waived the debt while the charge was out, or it was already paid, what was charged above it goes back (queued).
 */
async function debtCharged(db: Db, debtId: string, charged: number, intentId: string | null, paidBy: string, now: Date): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const d = await trx.selectFrom("rider_card_debts").select(["status", "amount_minor", "trip_id"]).where("debt_id", "=", debtId).forUpdate().executeTakeFirstOrThrow();
    const owed = d.status === "open" || d.status === "next_payment" ? Number(d.amount_minor) : 0;
    if (owed > 0) await trx.updateTable("rider_card_debts").set({ status: "paid", paid_at: now, paid_by: paidBy, next_retry_at: null, paid_intent_id: intentId }).where("debt_id", "=", debtId).execute();
    if (charged > owed && intentId) await queueRefundOn(trx, d.trip_id, intentId, charged - owed, now);
  });
}

/** One debt retry. Retries 1, 2, 3 at 1 h, 24 h, 72 h; after the third: the next payment. Recorded only once per try. Replaced in v0.18.228 by dailyTry (cardDebtRetry.ts); kept, unused (Rule 21). */
export async function retryDebt(db: Db, card: StripeCardApi, debt: { debt_id: string; rider_id: string; currency: string; amount_minor: string; payment_method_id: string | null; retries: number; created_at: Date }, now: Date): Promise<"paid" | "open" | "next_payment" | "skipped"> {
  const customerId = await customerOf(db, card, debt.rider_id, now);
  const key = `card_debt:${debt.debt_id}:${debt.retries}`;
  const op = debt.payment_method_id
    ? await chargeOnceOp(db, card, key, debt.debt_id, { amountMinor: Number(debt.amount_minor), currency: debt.currency, customerId, paymentMethodId: debt.payment_method_id, metadata: { purpose: "ride_debt", debtId: debt.debt_id } }, now)
    : null;
  if (op?.status === "done") {
    await debtCharged(db, debt.debt_id, (await plannedOp(db, key))?.amountMinor ?? Number(debt.amount_minor), op.stripeId, "retry", now);
    return "paid";
  }
  const retries = debt.retries + 1;
  const nextHours = DEBT_RETRY_HOURS[retries];
  const status = nextHours === undefined ? "next_payment" : "open";
  const done = await db
    .updateTable("rider_card_debts")
    .set({ retries, status, next_retry_at: nextHours === undefined ? null : new Date(debt.created_at.getTime() + nextHours * HOUR_MS) })
    .where("debt_id", "=", debt.debt_id)
    .where("status", "=", "open")
    .where("retries", "=", debt.retries)
    .executeTakeFirst();
  return Number(done.numUpdatedRows) > 0 ? status : "skipped";
}

/** A refused hold renewal is tried at most this many times (one key each). */
export const RENEW_TRIES = 3;
/**
 * L-RESCHEDULE-HOLD: what a new hold is for: the price of NOW + zone %, less the extra holds that last to the ride's end (a
 * booked ride changed to a dearer one kept the first, too small hold). Null = those extra holds cover it all.
 */
async function renewalAmount(db: Db, trip: HeldTrip, now: Date): Promise<{ amountMinor: number; end: Date } | null> {
  const ride = await db.selectFrom("trips").select(["kind", "scheduled_at"]).where("trip_id", "=", trip.trip_id).executeTakeFirstOrThrow();
  const end = ride.kind === "scheduled" && ride.scheduled_at ? new Date(ride.scheduled_at.getTime() + RIDE_COVER_MS) : new Date(now.getTime() + RENEW_BEFORE_MS);
  const extras = await db.selectFrom("trip_card_holds").select("amount_minor").where("trip_id", "=", trip.trip_id).where("status", "=", "held").where("hold_expires_at", ">=", end).execute();
  const cover = extras.reduce((sum, x) => sum + Number(x.amount_minor), 0);
  const need = holdAmountOf(cardPays(trip), await holdPercentOf(db, trip.zone_id)) - cover;
  if (chargeable(need, trip.currency)) return { amountMinor: need, end };
  return cover > 0 ? null : { amountMinor: Number(trip.hold_amount_minor), end };
}

/** A hold that ends before its (booked) ride is placed again; the old one is cancelled once the new one is recorded. */
export async function renewHold(db: Db, card: StripeCardApi, trip: HeldTrip, now: Date): Promise<boolean> {
  if (!trip.payment_method_id || !trip.hold_expires_at) return false;
  const customerId = await customerOf(db, card, trip.rider_id, now);
  const refusedOps = await renewalRefusals(db, trip.trip_id, trip.hold_expires_at);
  const refused = refusedOps.length;
  if (refused >= RENEW_TRIES) return false;
  // Fable 3b (a): the bank wants the rider (authentication_required): no blind retries; the rider confirms in the app
  // (PATCH the same card, switchMethod.ts), and the alert was raised at that refusal.
  if (refusedOps.some((o) => (o.result as { declineCode?: string } | null)?.declineCode === "authentication_required")) return false;
  const plan = await renewalAmount(db, trip, now);
  if (plan === null) return false; // the extra holds cover the ride to its end
  const key = `ride_hold:${trip.trip_id}:${trip.hold_expires_at.getTime()}${refused > 0 ? `:${refused}` : ""}`;
  // A wallet ride is not renewed behind the rider's back (walletAgreement.ts). Nothing is asked at Stripe; it is the same
  // state as a bank that wants the rider (authentication_required): one notice, the ride says confirm_needed, her new
  // approval in the sheet holds it, and unanswered it is paid in the car 2 h before pickup (reholdRefused.ts).
  if (!(await tripWalletOffSessionAllowed(db, trip.trip_id))) {
    await db.insertInto("card_ops").values({ op_key: key, kind: "hold", ref_id: trip.trip_id, status: "declined", stripe_id: null, result: JSON.stringify({ declineCode: "authentication_required", notAsked: true }), payload: null, created_at: now, done_at: now }).onConflict((oc) => oc.column("op_key").doNothing()).execute();
    await askRiderToConfirm(db, trip, now);
    return false;
  }
  const answer = (i: CardIntent | StoredIntentLike & { captureBefore?: Date }): OpAnswer => ({ id: i.id, ok: i.status === "requires_capture", result: { status: i.status, captureBefore: i.captureBefore?.toISOString() ?? null } });
  const op = await stripeOnce(
    db,
    { key, kind: "hold", ref: trip.trip_id, payload: { amountMinor: plan.amountMinor } },
    now,
    async (p) => {
      // Fable security H3 / M2: the rider is not in the app: the renewal is off-session. A bank that wants the rider to
      // confirm (authentication_required) is a refusal that names why, so the rider is asked to open the app.
      try {
        return answer(await card.hold({ amountMinor: p.amountMinor, currency: trip.currency, customerId, paymentMethodId: trip.payment_method_id!, metadata: { purpose: "ride_fare", tripId: trip.trip_id, riderId: trip.rider_id, renewal: "1", op: key }, idempotencyKey: key, offSession: true }));
      } catch (e) {
        if (e instanceof CardDeclined && e.declineCode === "authentication_required") return { id: "", ok: false, result: { declineCode: e.declineCode } };
        throw e;
      }
    },
    async () => {
      const found = await card.findIntentByOp(key);
      return found ? answer(found) : null;
    },
  );
  if (op.status !== "done" || !op.stripeId) {
    if (op.stripeId) await cancelLogged(card, op.stripeId);
    // Fable final review (SHOULD): a refused renewal is tried again (a new key per try, RENEW_TRIES at most), spaced by
    // the job's back-off (the throw below); after the last try an alert, and the end charges off-session as before.
    if (op.status === "declined") {
      const tries = (await renewalRefusals(db, trip.trip_id, trip.hold_expires_at)).length;
      const waitForRider = op.result["declineCode"] === "authentication_required";
      if (waitForRider) await askRiderToConfirm(db, trip, now);
      else await tellHoldRefused(db, trip, now); // owner decision 122: told at once, once
      if (tries < RENEW_TRIES && !waitForRider) throw new Error(`hold renewal refused (try ${tries} of ${RENEW_TRIES}); tried again later`);
      await alertOnce(db, `renewal_refused:${trip.trip_id}:${trip.hold_expires_at.getTime()}`, { zoneId: trip.zone_id, tripId: trip.trip_id, title: "A card hold could not be renewed", detail: `${trip.trip_id}: refused ${tries} times` }, now);
    }
    return false;
  }
  const newId_ = op.stripeId;
  const until = typeof op.result["captureBefore"] === "string" ? new Date(op.result["captureBefore"]) : new Date(now.getTime() + HOLD_LIFETIME_MS);
  const amountMinor = (await plannedOp(db, key))?.amountMinor ?? Number(trip.hold_amount_minor);
  const taken = await db.transaction().execute(async (trx) => {
    const row = await trx.selectFrom("trips").select(["card_state", "payment_intent_id", "ended_at"]).where("trip_id", "=", trip.trip_id).forUpdate().executeTakeFirst();
    if (row?.payment_intent_id === newId_) return true; // recorded by an earlier run
    if (row?.card_state !== "held" || row.payment_intent_id !== trip.payment_intent_id || row.ended_at !== null) return false;
    await trx.updateTable("trips").set({ payment_intent_id: newId_, hold_amount_minor: amountMinor, hold_expires_at: until }).where("trip_id", "=", trip.trip_id).execute();
    // The extra holds that end too early are part of the new hold.
    await trx.updateTable("trip_card_holds").set({ status: "to_release" }).where("trip_id", "=", trip.trip_id).where("status", "=", "held").where("hold_expires_at", "<", plan.end).execute();
    return true;
  });
  // After the commit: the hold that is no longer the trip's is cancelled (the new one when the trip moved on).
  await cancelLogged(card, taken ? trip.payment_intent_id! : newId_);
  return taken;
}

/**
 * Payment audit 6: a going card ride with a driver and nothing held, whose price rose above the part Movera credit pays
 * (paid waiting, credit spent elsewhere): price + zone % of the card part is held off-session, once per amount. Refused =
 * no hold (never tried again for that amount); the end charges the card or opens the debt.
 * L-TWO-HOLDS: a dearer route or a raise asks for its own hold in the same seconds. While that one is out, or once it is on
 * the ride, this one is not placed, or is given back (`unused`: its key is used up, so the next one has a new key).
 */
const extraUnderWay = async (ex: Executor, tripId: string, now: Date): Promise<boolean> =>
  (await ex.selectFrom("card_ops as o").select("o.op_key").where("o.ref_id", "=", tripId).where("o.kind", "=", "hold_extra").where("o.status", "in", ["pending", "done"]).where("o.created_at", ">", new Date(now.getTime() - ORPHAN_AFTER_MS))
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM trip_card_holds h WHERE h.payment_intent_id = o.stripe_id)`).limit(1).executeTakeFirst()) !== undefined;
const extrasHeld = async (ex: Executor, tripId: string, now: Date): Promise<number> =>
  (await ex.selectFrom("trip_card_holds").select("amount_minor").where("trip_id", "=", tripId).where("status", "=", "held").where("hold_expires_at", ">", now).execute()).reduce((sum, x) => sum + Number(x.amount_minor), 0);
async function holdMissing(db: Db, card: StripeCardApi, now: Date, limit: number): Promise<void> {
  const going = await db.selectFrom("trips").selectAll().where("card_state", "is", null).where("payment_intent_id", "is", null).where("payment_method", "in", [...CARD_METHODS]).where("payment_method_id", "is not", null).where("driver_id", "is not", null).where("ended_at", "is", null)
    .where(sql<boolean>`fare_minor - coalesce(wallet_applied_minor, 0) > 0`).where(notBackedOff(sql<string>`trips.trip_id`, now)).orderBy("created_at").limit(limit).execute();
  await each(db, now, going, (t) => t.trip_id, async (trip) => {
    const due = cardPays(trip);
    if (await extraUnderWay(db, trip.trip_id, now)) return false;
    const cover = await extrasHeld(db, trip.trip_id, now);
    const amount = holdAmountOf(due, await holdPercentOf(db, trip.zone_id)) - cover;
    if (due <= cover || !chargeable(amount, trip.currency) || !(await tripWalletOffSessionAllowed(db, trip.trip_id))) return false;
    const base = `ride_hold_late:${trip.trip_id}:${amount}`;
    const unused = await db.selectFrom("card_ops").select("op_key").where("ref_id", "=", trip.trip_id).where("kind", "=", "hold").where("status", "=", "declined").where(sql<boolean>`starts_with(op_key, ${base}) AND result->>'unused' = 'true'`).execute();
    const key = unused.length > 0 ? `${base}:u${unused.length}` : base;
    const customerId = await customerOf(db, card, trip.rider_id, now);
    const answer = (i: CardIntent | (StoredIntentLike & { captureBefore?: Date })): OpAnswer => ({ id: i.id, ok: i.status === "requires_capture", result: { captureBefore: i.captureBefore?.toISOString() ?? null } });
    const op = await stripeOnce(db, { key, kind: "hold", ref: trip.trip_id }, now,
      async () => answer(await card.hold({ amountMinor: amount, currency: trip.currency, customerId, paymentMethodId: trip.payment_method_id!, metadata: { purpose: "ride_fare", tripId: trip.trip_id, riderId: trip.rider_id, op: key }, idempotencyKey: key, offSession: true })),
      async () => {
        const found = await card.findIntentByOp(key);
        return found ? answer(found) : null;
      });
    if (op.status !== "done" || !op.stripeId) return false;
    const intentId = op.stripeId;
    const holdEnd = typeof op.result["captureBefore"] === "string" ? new Date(op.result["captureBefore"]) : new Date(now.getTime() + HOLD_LIFETIME_MS);
    const taken = await db.transaction().execute(async (trx) => {
      const row = await trx.selectFrom("trips").select(["card_state", "payment_intent_id", "ended_at", "payment_method_id"]).where("trip_id", "=", trip.trip_id).forUpdate().executeTakeFirst();
      if (row?.payment_intent_id === intentId) return true; // recorded by an earlier run
      if (!row || row.card_state || row.payment_intent_id || row.ended_at !== null || row.payment_method_id !== trip.payment_method_id) return false;
      if ((await extrasHeld(trx, trip.trip_id, now)) !== cover || (await extraUnderWay(trx, trip.trip_id, now))) return false;
      await trx.updateTable("trips").set({ payment_intent_id: intentId, hold_amount_minor: amount, hold_expires_at: holdEnd, card_state: "held", payment_status: "authorized" }).where("trip_id", "=", trip.trip_id).execute();
      return true;
    });
    if (!taken) {
      await cancelLogged(card, intentId);
      await db.updateTable("card_ops").set({ status: "declined", result: JSON.stringify({ unused: true }) }).where("op_key", "=", key).execute();
    }
    return taken;
  });
}

/** The refused renewals of the hold that ends at `holdEnd` (their stored answer names the decline code). */
export async function renewalRefusals(ex: Executor, tripId: string, holdEnd: Date): Promise<Array<{ op_key: string; result: unknown }>> {
  return ex.selectFrom("card_ops").select(["op_key", "result"]).where("ref_id", "=", tripId).where("kind", "=", "hold").where("status", "=", "declined").where("op_key", "like", `ride_hold:${tripId}:${holdEnd.getTime()}%`).execute();
}

/**
 * Fable security H3 (contract.json#cardPayments.renewalConfirm): the bank wants the rider to confirm the renewed hold
 * (off-session, authentication_required): one push + bell notice per trip, in her language, opening the trip.
 */
async function askRiderToConfirm(db: Db, trip: HeldTrip, now: Date): Promise<void> {
  const sent = await db.selectFrom("notifications").select("notification_id").where("subject_id", "=", trip.rider_id).where("kind", "=", "card_confirm_needed").where("trip_id", "=", trip.trip_id).executeTakeFirst();
  if (sent) return;
  const words = (contract as unknown as { cardPayments: { renewalConfirm: { title: Record<Lang, string>; body: Record<Lang, string> } } }).cardPayments.renewalConfirm;
  const lang = await noticeLanguage(db, { actor: "rider", id: trip.rider_id }, trip.zone_id);
  const { texts, ...text } = noticeTexts(lang, (l) => ({ title: words.title[l], body: words.body[l] }));
  await notify(db, { audience: "rider", subjectId: trip.rider_id, kind: "card_confirm_needed", ...text, deepLink: `movera-rider://trips/${trip.trip_id}`, tripId: trip.trip_id, data: { tripId: trip.trip_id, texts } }, now);
}

const HELD_COLUMNS = ["trip_id", "rider_id", "zone_id", "status", "currency", "fare_minor", "wallet_applied_minor", "fare_lines", "payment_status", "payment_method_id", "ended_at", "payment_intent_id", "hold_amount_minor", "hold_expires_at", "refunded_minor"] as const;

/** One item of the sweep: its failure is logged by id, backed off (cardOps.noteFailure) and never stops the others. */
export async function each<T>(db: Db, now: Date, items: readonly T[], id: (item: T) => string, work: (item: T) => Promise<boolean>): Promise<number> {
  let n = 0;
  for (const item of items) {
    try {
      if (await work(item)) n++;
      await noteSuccess(db, id(item), now);
    } catch (error) {
      const tries = await noteFailure(db, id(item), error, now).catch(() => 0);
      console.warn(JSON.stringify({ msg: "card job: item failed; backed off", ref: id(item), tries, error: (error as Error).message.slice(0, 200) }));
    }
  }
  return n;
}

/**
 * L-EXTRA-HOLD-LEFT (2026-12-22): a card ride Movera credit covered has no main hold, so the settling above never sees the
 * extra hold a raise or a dearer route placed. Once the ride has ended and the card owes nothing (no paid end, or a price
 * the credit and refunds cover), that hold goes to the release queue; one past its bank time is only closed (settleTrip's
 * rule). Kept: a going ride, a ride with a main hold, a paid end with a card part left, and any ride with a capture or
 * charge that is not refused (sent without an answer, or done and not yet written on the hold). A fee of such a ride is in
 * her wallet (chargeRiderFee), never on this hold. No charge, no capture. Old ones too, `limit` per run.
 */
async function releaseLeftExtras(db: Db, now: Date, limit: number): Promise<void> {
  await sql`
    UPDATE trip_card_holds SET status = CASE WHEN hold_expires_at > ${now} THEN 'to_release' ELSE 'released' END
     WHERE status = 'held' AND payment_intent_id IN (
       SELECT h.payment_intent_id FROM trip_card_holds h JOIN trips t ON t.trip_id = h.trip_id
        WHERE h.status = 'held' AND t.ended_at IS NOT NULL AND t.card_state IS NULL AND t.payment_intent_id IS NULL
          AND ((t.status <> 'completed' AND coalesce(t.payment_status, '') NOT IN ('captured', 'partially_refunded', 'refunded'))
               OR t.fare_minor - coalesce(t.wallet_applied_minor, 0) - t.refunded_minor <= 0)
          AND NOT EXISTS (SELECT 1 FROM card_ops o WHERE o.ref_id = t.trip_id AND o.kind IN ('capture', 'charge') AND o.status <> 'declined')
        ORDER BY h.created_at LIMIT ${limit} FOR UPDATE OF h SKIP LOCKED)`.execute(db);
}

/** F22 4A: a ride whose card is still held this long after its end gets ONE alert. */
export const HELD_LATE_MS = 60 * 60 * 1000;
/** F22 4A (ANSWERS-F 18:57): the alert's title (sv "En resas kortbetalning är inte klar", fr "Le paiement par carte d'une course n'est pas terminé"). */
export const HELD_LATE_TITLE = "A ride's card payment is not finished";

/** F22 5D (ANSWERS-F 19:52): the alert's title (sv "En resas kortdel drogs aldrig", fr "La part carte d'une course n'a jamais été débitée"). */
export const NEVER_CHARGED_TITLE = "The card part of a ride was never charged";
/** F22 5D: the key of that alert; the invoice of the ride waits until an admin has solved it (cardOnReceipt.ts). */
export const neverChargedKey = (tripId: string) => `card_part_never_charged:${tripId}`;

/**
 * F22 (L-INVOICE-HELD-FOREVER), the card job's checks that need no Stripe, so they run while Stripe is off or silent:
 *   4A: one alert per ride whose card is still held HELD_LATE_MS after its end (key card_held_late:<trip>, so never twice);
 *       solved by the job itself once the ride is no longer held.
 *   5D: the 7-day rule stays (NO_HOLD_CHARGE_MS: never charged late, no debt). A paid card ride with nothing held that
 *       ended after the rule was deployed and whose card part never came in gets, past its 7 days, ONE alert (key
 *       card_part_never_charged:<trip>, detail = the trip id and the amount). Not when a charge of the ride was taken or is
 *       still out, nor when it has a card debt, nor when refunds cover the card part.
 */
async function lateCardChecks(db: Db, now: Date, limit: number): Promise<void> {
  const from = await noHoldFrom(db);
  if (from !== null) {
    const never = await db
      .selectFrom("trips")
      .select([...HELD_COLUMNS, "payment_method", "card_state"])
      .where("payment_method", "in", [...CARD_METHODS])
      .where("card_state", "is", null)
      .where("payment_intent_id", "is", null)
      .where((eb) => eb.or([eb("status", "=", "completed"), eb("payment_status", "in", ["captured", "partially_refunded", "refunded"])]))
      .where("ended_at", ">", from)
      .where("ended_at", "<", new Date(now.getTime() - NO_HOLD_CHARGE_MS))
      .where(sql<boolean>`trips.fare_minor - coalesce(trips.wallet_applied_minor, 0) - coalesce(trips.refunded_minor, 0) > 0`)
      .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM card_alerts a WHERE a.alert_key = 'card_part_never_charged:' || trips.trip_id)`)
      .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM rider_card_debts d WHERE d.trip_id = trips.trip_id)`)
      .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM card_ops o WHERE o.ref_id = trips.trip_id AND o.kind = 'charge' AND o.status <> 'declined')`)
      .orderBy("ended_at")
      .limit(limit)
      .execute();
    for (const t of never) {
      const part = cardPays(t) - Number(t.refunded_minor ?? 0);
      if (!isCardMethod(t.payment_method) || !paidEnd(t) || part <= 0) continue;
      await alertOnce(db, neverChargedKey(t.trip_id), { zoneId: t.zone_id, tripId: t.trip_id, title: NEVER_CHARGED_TITLE, detail: `${t.trip_id} · ${moneyText({ amountMinor: part, currency: t.currency as CurrencyCode })}` }, now);
    }
  }
  const late = await db
    .selectFrom("trips")
    .select(["trip_id", "zone_id"])
    .where("card_state", "=", "held")
    .where("ended_at", "is not", null)
    .where("ended_at", "<", new Date(now.getTime() - HELD_LATE_MS))
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM card_alerts a WHERE a.alert_key = 'card_held_late:' || trips.trip_id)`)
    .orderBy("ended_at")
    .limit(limit)
    .execute();
  for (const t of late) await alertOnce(db, `card_held_late:${t.trip_id}`, { zoneId: t.zone_id, tripId: t.trip_id, title: HELD_LATE_TITLE, detail: t.trip_id }, now);
  await sql`UPDATE card_alerts a SET solved_at = ${now}, solved_by = 'card_job' WHERE a.solved_at IS NULL AND a.alert_key LIKE 'card_held_late:%'
    AND NOT EXISTS (SELECT 1 FROM trips t WHERE t.trip_id = a.trip_id AND t.card_state = 'held')`.execute(db);
}

/**
 * The card sweep (one run): ended trips still held are settled, holds about to end are renewed, debts due are retried.
 * Fable deep audit C1 / H3: run with NO transaction (the timer's prepare step). Candidates are read without locks;
 * each item is its own claim (outbox row), Stripe call and short record transaction, so a failure of one item never
 * undoes another and no row lock is held while Stripe answers.
 */
export async function cardSweep(db: Db, now: Date, limit = 50): Promise<{ settled: number; renewed: number; retried: number; refunded: number }> {
  const card = cardFlows();
  const out = { settled: 0, renewed: 0, retried: 0, refunded: 0 };
  if (!card) {
    // F22: needs no Stripe; runs while Stripe is off too.
    await lateCardChecks(db, now, limit);
    return out;
  }
  const ended = await db.selectFrom("trips").select(HELD_COLUMNS).where("card_state", "=", "held").where("ended_at", "is not", null).where(notBackedOff(sql<string>`trips.trip_id`, now)).orderBy("ended_at").limit(limit).execute();
  out.settled = await each(db, now, ended, (t) => t.trip_id, async (trip) => (await settleTrip(db, card, trip as HeldTrip, now)) !== "skipped");
  // Payment audit 6: ended card rides that never had a hold (Movera credit covered the price at booking) and whose card
  // owes something now: charged on the saved card, refused = the card debt.
  const from = await noHoldFrom(db); // only rides that ended after this rule was deployed; not known = none
  const bare = from === null ? [] : await db.selectFrom("trips").select([...HELD_COLUMNS, "payment_method", "card_state"]).where((eb) => eb.or([eb("status", "=", "completed"), eb("payment_status", "in", ["captured", "partially_refunded", "refunded"])])).where("card_state", "is", null).where("payment_intent_id", "is", null).where("payment_method", "in", [...CARD_METHODS]).where("ended_at", ">", new Date(Math.max(from.getTime(), now.getTime() - NO_HOLD_CHARGE_MS))).where(sql<boolean>`fare_minor - coalesce(wallet_applied_minor, 0) - refunded_minor > 0`).where(notBackedOff(sql<string>`trips.trip_id`, now)).orderBy("ended_at").limit(limit).execute();
  out.settled += await each(db, now, bare.filter((t) => settlesWithoutHold(t, now, from)), (t) => t.trip_id, async (trip) => (await settleTrip(db, card, trip as HeldTrip, now)) !== "skipped");
  await lateCardChecks(db, now, limit);
  // The same ride while it is going, once it has a driver: the card part is held as soon as there is one.
  await holdMissing(db, card, now, limit);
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
        // Payment audit 1 (2026-12-22): never while a live ride has no driver: nobody may be waiting any more. A driver
        // who takes it later gets its new hold in the next run.
        eb.and([eb("kind", "=", "live"), eb("driver_id", "is not", null), eb("hold_expires_at", "<=", soon)]),
        eb.and([eb("kind", "=", "scheduled"), eb("scheduled_at", "<=", new Date(now.getTime() + REHOLD_BEFORE_PICKUP_MS)), eb("hold_expires_at", "<", sql<Date>`scheduled_at + interval '12 hours'`)]),
      ]),
    )
    .limit(limit)
    .execute();
  out.renewed = await each(db, now, ending, (t) => t.trip_id, (trip) => renewHold(db, card, trip as HeldTrip, now));
  // Owner decision 122: a booked ride whose new hold was refused is paid in the car 2 h before pickup; late holds go back.
  await moveRefusedToCar(db, now, limit);
  await giveBackLateHolds(db, card, now, limit);
  await releaseLeftExtras(db, now, limit).catch((e: Error) => console.warn(JSON.stringify({ msg: "card job: left extra holds not released; tried again next run", error: e.message.slice(0, 200) })));
  // Owner rule 2026-12-14: extra holds of refused / withdrawn / expired route changes are cancelled.
  const toRelease = await db.selectFrom("trip_card_holds").select(["payment_intent_id"]).where("status", "=", "to_release").where(notBackedOff(sql<string>`trip_card_holds.payment_intent_id`, now)).orderBy("created_at").limit(limit).execute();
  await each(db, now, toRelease, (x) => x.payment_intent_id, async (x) => {
    try {
      await card.cancel(x.payment_intent_id);
    } catch (error) {
      // L-HOLD-CANCEL-REFUSED-RELEASED (Fable L 2026-12-23): Stripe refuses to cancel a hold already cancelled or already
      // taken (captured by hand in the dashboard). The hold is read again: cancelled = released; taken = money left her
      // card outside the server: one alert naming the amount Stripe took (amount_received), and the hold leaves the queue
      // as taken_outside (supervisor NO on #478: an end to the tries; counted nowhere, never released). Anything else
      // (still held, an outage) is tried again with back-off, as before.
      if (!(error instanceof StripeRefused)) throw error;
      const seen = await card.retrieveIntent(x.payment_intent_id);
      if (seen.status === "succeeded") {
        const trip = await db.selectFrom("trip_card_holds").select("trip_id").where("payment_intent_id", "=", x.payment_intent_id).executeTakeFirst();
        // L-HOLD-TAKEN-NO-AMOUNT: only what Stripe says it took; without amount_received no amount is named (never the hold's size).
        const taken = typeof seen.amountReceivedMinor === "number" ? { amountMinor: seen.amountReceivedMinor, currency: seen.currency } : null;
        const what = taken ? `${moneyText(taken)} taken (${taken.amountMinor} ${taken.currency} in minor units)` : "taken, amount not known (Stripe did not say)";
        await alertOnce(db, `hold_taken_outside:${x.payment_intent_id}`, { tripId: trip?.trip_id ?? null, title: "A ride hold was taken outside the server (Stripe refused to cancel it)", detail: `${x.payment_intent_id}: ${what}; check it in Stripe and give it back if it is not due` }, now);
        await db.updateTable("trip_card_holds").set({ status: "taken_outside" }).where("payment_intent_id", "=", x.payment_intent_id).where("status", "=", "to_release").execute();
        return false;
      }
      if (seen.status !== "canceled") throw error;
    }
    await db.updateTable("trip_card_holds").set({ status: "released" }).where("payment_intent_id", "=", x.payment_intent_id).where("status", "=", "to_release").execute();
    return true;
  });
  // v0.18.228 (debtWallet.dailyRetry): the daily try replaces the 1 h / 24 h / 72 h due list (retryDebt kept, unused).
  await dropSmallDebts(db, now).catch((e: Error) => console.warn(JSON.stringify({ msg: "card job: small debts not dropped; tried again next run", error: e.message.slice(0, 200) })));
  out.retried = await dailyCardDebtTries(db, card, now, limit, each);
  await healCreditPaysCardDebt(db, now, limit); // v0.18.228 debtWallet.creditPaysDebt: heals a crash between the debt and the credit step
  await cleanupPayNowIntents(db, card, now, limit).catch((e: Error) => console.warn(JSON.stringify({ msg: "card job: pay-now cleanup failed", error: e.message.slice(0, 200) }))); // v0.18.228 debtWallet.payNow
  // Fable 2 M1: card refunds queued by admin refunds (and over-charges) are sent here, no transaction open.
  try {
    out.refunded = await sendQueuedRefunds(db, cardServer(), now, limit);
  } catch (error) {
    console.warn(JSON.stringify({ msg: "card job: refund send failed; tried again next run", error: (error as Error).message.slice(0, 200) }));
  }
  return out;
}

/** GET for the rider app's debt notice: the open card debts (contract.json#cardPayments.debt). */
export async function riderCardDebts(ex: Executor, riderId: string) {
  // Fable 2 M5: CardDebt as the contract has it ({ amount, tripId, status, createdAt, nextRetryAt }); paid and waived
  // debts are not listed.
  const rows = await ex.selectFrom("rider_card_debts").select(["trip_id", "currency", "amount_minor", "status", "created_at", "next_retry_at"]).where("rider_id", "=", riderId).where("status", "in", ["open", "next_payment"]).orderBy("created_at").execute();
  return rows.map((r) => ({ amount: { amountMinor: Number(r.amount_minor), currency: r.currency }, tripId: r.trip_id, status: r.status as "open" | "next_payment", createdAt: r.created_at.toISOString(), nextRetryAt: r.status === "open" && r.next_retry_at ? r.next_retry_at.toISOString() : null }));
}

/**
 * Admin refund of a card trip (contract.json#cardPayments.refunds): Fable 2 M1 + M10, the card part is QUEUED in the
 * refund's transaction (cardRefund.queueTripRefund) and sent by the card job with no transaction open.
 */
export { queueTripRefund } from "./cardRefund.js";
