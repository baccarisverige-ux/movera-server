import { randomBytes } from "node:crypto";
import { withHoldSum } from "../payments/holdSum.js";
import { namedOnTrip, resolveAirportPlaces } from "../airports/service.js";
import { discountAllowsMethod, discountCanBeHeld, holdAtBooking, quoteDiscountMinor } from "../promotions/wire.js";
import { maxRiderDebtOf, riderDebt } from "../riders/debt.js";
import { writeAutoMessage } from "./messages.js";
import { checkOpenBookedCap, checkWindow, planBookedRide } from "../reservations/service.js";
import { LIST_HELD } from "../reservations/view.js";
import { appendTripEvent } from "../db/tripLog.js";
import { checkPaymentMethod } from "./finish.js";
import { cancelHoldQuietly, cardHoldAtBooking, placeCardHold, holdChanged, shownHoldPercentOf, type PlacedHold } from "../payments/rideCard.js";
import { switchCardHoldOf } from "../payments/switchMethod.js";
import { cardRenewalOf, cardRenewalsOf } from "../payments/reholdRefused.js";
import { isCardRefusal } from "../payments/cardLimits.js";
import { holdAmountOf, isCardMethod, laterRideRefuses } from "../payments/cardZone.js";
import { extraHoldForChange, prepareRaiseHold, type PreparedExtra } from "../payments/extraHold.js";
import { commissionOf } from "../rules/commission.js";
import { TERMS_REASON, termsAccepted } from "../content/routes.js";
import { sql } from "kysely";
import { contract } from "../contract/contract.js";
import { schemaProblem } from "../contract/schemas.js";
import type { Db, Executor, Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { ApiError, badRequest } from "../http/errors.js";
import { riderBlocked, suspendedError } from "../riders/moderation.js";
import { BOOKED_NOT_STARTED, RIDE_GOING } from "../auth/limitedSession.js";
import { newId } from "../ids.js";
import { nextStatus, TERMINAL, type TripStatus } from "../rules/transitions.js";
import { sameExtras, asksSeatOutsideChildSeat, extrasOf } from "../rules/priceExtras.js";
import { zoneAt } from "../config/zoneLookup.js";
import { airportExtras } from "../pricing/airport.js";
import { circleBooking } from "../quotes/pickupLock.js";
import { fixView } from "../drivers/service.js";
import { contractAtLeast } from "../drivers/reminders.js";
import { haversineKm, type Router } from "../maps/routing.js";
import { movedLine, type MovedLine } from "./movedLine.js";
import { estimateEta, etaForRead } from "./eta.js";
import { walletCovers } from "./ride/money.js";
import { withRiderPin } from "./pinSource.js";
import { afterRiderCancel, bookingRulesFor, newPin, feeSplit, riderCancelFee, riderFeeColumns, riderFeeSharePct, pickupMoveLimitOf, type RiderFee } from "./ride.js";
import { FREE_END_COLUMNS } from "./ride/money.js";
import { expectShownFee } from "./ride/cancel.js";
import type { PricingDocument } from "../rules/fare.js";
import { checkMaxStops } from "./onTripSettings.js";
import { checkMinTripLive } from "../quotes/minTrip.js";
import { applyCommand, expectVersion, lockOwnTrip, readOwnTrip } from "./commands.js";
import { startSearch, stopSearch } from "../dispatch/runtime.js";
import { raiseMaxFactor } from "../config/raiseLimit.js";
import { tripProjection, type Viewer } from "./projection.js";
import { withCallOpenUntil, withCallsOn } from "../calls/openUntil.js";
import type { CallSettings } from "../calls/settings.js";
import { assertAdminTripScope, type MessageWho } from "./messages.js";
import { refuseOldApp, type AppClient } from "../config/appUpdate.js";
import { checkPriceChange } from "../quotes/priceChangeAsk.js";
import { normaliseGuestName } from "./guestName.js";
import { sameBookedRide, samePlace, wantsAnotherCar } from "./sameBooked.js";
import { guardSellerSnapshot } from "../finance/invoices.js";

/** Trip requests, reads and the rider's cancel (contract §3, §7). */

const RIDER_REASONS: readonly string[] = (contract as unknown as { cancelReasons: { rider: string[] } }).cancelReasons.rider;

type Place = { address?: string; lat: number; lng: number };
type CreateTrip = {
  quoteId: string;
  categoryId: string;
  pickup: Place;
  dropoff: Place;
  stops: Place[];
  kind: "live" | "scheduled";
  scheduledAt?: string;
  paymentMethod: string;
  paymentMethodId?: string;
  /** v0.18.226 P1 step 6 (cardPayments.walletAgreement): sent with apple_pay / google_pay. */ walletAgreement?: { version: number; accepted: boolean };
  notes?: string;
  /** v0.18.33 (owner Q6): the per-ride wallet switch; missing = on. */
  walletFirst?: boolean;
  /** v0.18.174 (contract.json#priceChangeAsk): the quote the rider saw, and whether he accepted a higher fresh price. */
  agreedQuoteId?: string;
  priceAccepted?: boolean;
  /** Fable research M1 (contract.json#cardPayments.holdShown): the card hold the rider saw on the quote. */
  cardHoldShown?: { amountMinor: number; currency: string };
};

/**
 * v0.18.222 amended 2026-12-14 (contract.json#pickupLock.circle.booking): the moved pickup is within the quote's stored
 * circle (measured from its ROOT's pickup when the quote was made by a lock) and in the same price area (the open zone
 * at the new pickup is the quote's, the same airport-zone membership); else quote_mismatch with the pickupLock detail.
 */
async function checkPickupCircle(trx: Trx, quote: { pickup: unknown; dropoff: unknown; zone_id: string; price_extras: unknown; pickup_lock_meters: number | null; lock_root_id: string | null }, body: CreateTrip): Promise<void> {
  let origin = quote.pickup as Place;
  if (quote.lock_root_id !== null) {
    const root = await trx.selectFrom("quotes").select("pickup").where("quote_id", "=", quote.lock_root_id).executeTakeFirst();
    if (root !== undefined) origin = root.pickup as Place;
  }
  const zone = await zoneAt(trx, body.pickup);
  const airport = await airportExtras(trx, body.pickup, body.dropoff);
  const check = circleBooking(
    { origin, meters: quote.pickup_lock_meters ?? 0, zoneId: quote.zone_id, pickupInAirportZone: extrasOf(quote.price_extras as Record<string, unknown> | null).pickupInAirportZone === true },
    { pickup: body.pickup, zoneId: zone?.zoneId ?? null, zoneOpen: zone?.open === true, pickupInAirportZone: airport.pickupInAirportZone === true },
  );
  if (!check.ok) throw new ApiError("invalid_request", "The ride does not match its price. Ask for a new one.", { reason: "quote_mismatch", details: [`pickupLock:${check.why}`] });
}

/** The pricing document a quote was priced with (its version in its scope's history), or null. */
async function quotedPricing(ex: Executor, quote: { zone_id: string; pricing_version: number; pricing_scope: string | null }): Promise<PricingDocument | null> {
  const row = await ex.selectFrom("config_history").select("document").where("doc", "=", "pricing").where("zone_id", "=", quote.pricing_scope ?? quote.zone_id).where("version", "=", quote.pricing_version).executeTakeFirst();
  return (row?.document as PricingDocument | undefined) ?? null;
}

/**
 * POST /trips: books the rider's quote. The trip starts `quoted` with the quote's price, takes `request`, and a
 * live trip takes `start_search` at once (a scheduled one stays `requested` until its time, §6.1). Dispatch starts
 * from the search started in the same transaction (dispatch/runtime.ts).
 */
const PAYMENT_METHODS = (contract as unknown as { paymentMethods: string[] }).paymentMethods;

/**
 * Fable final review (SHOULD, M10): the card hold of a booking is placed BEFORE POST /trips opens its transaction (no
 * row lock while Stripe answers). Fable re-review (MUST): one idempotency key PER TRY (ride_hold:quote:<quote>:<try id>):
 * a booking that failed after its hold (its hold cancelled) and is sent again never gets Stripe's replay of the
 * cancelled hold. The transaction records it (createTrip);
 * a hold it did not record (an error, a refused booking) is cancelled at once (dropUnusedBookingHold) and by the orphan
 * sweep. Undefined = nothing prepared (not a card booking, or the quote is already used / expired / not this rider's:
 * the transaction answers that).
 */
export async function prepareBookingHold(db: Db, riderId: string, request: unknown, supported: readonly string[], now: Date, contractVersion?: unknown): Promise<PlacedHold | null | undefined> {
  const body = (request ?? {}) as Partial<CreateTrip>;
  if (typeof body.paymentMethod !== "string" || !isCardMethod(body.paymentMethod) || typeof body.quoteId !== "string") return undefined;
  const quote = await db.selectFrom("quotes").selectAll().where("quote_id", "=", body.quoteId).executeTakeFirst();
  if (!quote || quote.rider_id !== riderId || quote.used_at !== null || quote.expires_at.getTime() <= now.getTime()) return undefined;
  if ((quote as { upgrade_for_trip_id?: string | null }).upgrade_for_trip_id) return undefined;
  if (body.kind !== "live" && body.kind !== "scheduled") return undefined;
  // cardPayments.laterRides: nothing is held; the transaction answers it.
  if (laterRideRefuses({ kind: body.kind }, body.paymentMethod)) return undefined;
  // A later ride sent again after a lost answer: createTrip answers the first one, so nothing is held a second time.
  if (!wantsAnotherCar(request) && (await sameBookedRide(db, riderId, quote.scheduled_at, body, now))) return undefined;
  // A ride now while the booked ride is going: nothing is held; the transaction answers it.
  if (body.kind === "live" && (await goingBookedRide(db, riderId))) return undefined;
  const debt = await riderDebt(db, riderId, quote.currency);
  const rules = await bookingRulesFor(db, quote.zone_id, body.kind, String(body.categoryId ?? quote.category_id), await quotedPricing(db, quote), debt > 0 ? true : body.walletFirst);
  const wallet = rules.walletFirst ? await walletCovers(db, riderId, quote.currency, Number(quote.total_minor)) : 0;
  // Plan job 3 (contract 0.18.247): the card pays the price less the wallet part less Movera's discount (cardPays).
  const cardPart = Math.max(0, Number(quote.total_minor) - wallet - quoteDiscountMinor(quote));
  // Fable research M1 (contract.json#cardPayments.holdShown): never hold more than the rider saw. A booking that sends
  // back the amount shown is refused (409 card_hold_changed, nothing held) when the real hold is higher.
  const shown = body.cardHoldShown;
  // Card off in the zone: nothing is held; the transaction answers the method.
  const pct = shown && typeof shown.amountMinor === "number" ? await shownHoldPercentOf(db, quote.zone_id) : null;
  if (shown && pct !== null) {
    const expected = holdAmountOf(cardPart, pct);
    if (expected > shown.amountMinor || shown.currency !== quote.currency) throw holdChanged(expected);
  }
  // The booking transaction will refuse the quote's discount (holdAtBooking, 409 discount_not_available: an older app, or
  // the promotion can no longer give it): nothing is held on the card first.
  if (!discountAllowsMethod(quote, body.paymentMethod, contractVersion) || !(await discountCanBeHeld(db, quote, riderId))) return undefined;
  try {
    await checkPaymentMethod(db, quote.zone_id, body.paymentMethod, supported);
    return await placeCardHold(db, { tripId: null, quoteId: quote.quote_id, riderId, zoneId: quote.zone_id, method: body.paymentMethod, paymentMethodId: body.paymentMethodId ?? null, walletAgreement: body.walletAgreement, currency: quote.currency, amountMinor: cardPart, idempotencyKey: `ride_hold:quote:${quote.quote_id}:${randomBytes(8).toString("hex")}` }, now, db);
  } catch (error) {
    // Only Stripe's answers (402 declined / bank check) come from here; any other problem (method off, card not saved,
    // card payments not available) is left to the booking transaction, which answers it in its usual order.
    const reason = error instanceof ApiError ? error.options.reason : undefined;
    if (reason === "payment_declined" || reason === "payment_action_required") throw error;
    // v0.18.226 (cardTestingLimits / walletBinding): a block and the server's own wallet refusal are answered at once.
    if (reason === "card_attempts_blocked" || isCardRefusal(error)) throw error;
    // Fable re-review (SHOULD): no answer from Stripe (an outage, a timeout) fails the booking at once with
    // payments_unavailable; it is never tried again inside the booking transaction.
    if (reason === "payments_unavailable" || !(error instanceof ApiError)) throw new ApiError("unavailable", "Card payment is not available now.", { reason: "payments_unavailable" });
    return undefined;
  }
}

/** A prepared booking hold no trip took (the booking failed or was refused) is cancelled at once (never throws). */
export async function dropUnusedBookingHold(db: Db, placed: PlacedHold | null | undefined): Promise<void> {
  if (!placed) return;
  const taken = await db.selectFrom("trips").select("trip_id").where("payment_intent_id", "=", placed.intentId).executeTakeFirst();
  if (!taken) await cancelHoldQuietly(placed.intentId);
}

const rideGoing = (): ApiError => new ApiError("conflict", "You already have a ride going.", { reason: "active_trip_exists" });

export async function createTrip(trx: Trx, riderId: string, request: unknown, options: { paymentMethods: readonly string[]; now: Date; /** The answer is a ride booked before, not a new one. */ onAlreadyBooked?: () => void; app?: AppClient | null; /** X-Contract-Version: a discount on a card price only from 0.18.247 on. */ contractVersion?: unknown; placedHold?: PlacedHold | null; /** v0.18.226 cardTestingLimits: the pool, for the card attempt count (never this transaction). */ pool: Db }): Promise<TripRow> {
  // v0.18.10 (contract.json#finish.paymentMethods.booking): a method that does not exist (wallet, unknown) gets its clear
  // reason, not a schema error. (google_pay is a method again since v0.18.223, cardPayments.googlePay.)
  const asked = (request as { paymentMethod?: unknown } | null)?.paymentMethod;
  if (typeof asked === "string" && !PAYMENT_METHODS.includes(asked)) throw badRequest("This payment method cannot be used. Choose another one.", "payment_method_not_available");
  // v0.18.205 (contract.json#guestBooking): the guest name is checked and normalised first (its own reason; the message
  // never repeats it), whatever the zone's guestBooking switch says; the schema then sees the normalised value.
  const guestAsked = request !== null && typeof request === "object" && "guestName" in (request as Record<string, unknown>);
  const guest = normaliseGuestName(guestAsked ? (request as Record<string, unknown>)["guestName"] : undefined);
  if (!guest.ok) throw badRequest("The guest's name is not valid. Use 2-40 letters; spaces, hyphens and apostrophes are allowed.", "invalid_guest_name");
  if (guestAsked) request = { ...(request as Record<string, unknown>), guestName: guest.value };
  // anotherCar (L-LATER-DOUBLE): "one more car" for the same time and place. Taken out first, so a contract copy that does
  // not know it yet does not refuse the booking.
  const anotherCar = wantsAnotherCar(request);
  if (request !== null && typeof request === "object" && "anotherCar" in request) {
    const { anotherCar: value, ...rest } = request as Record<string, unknown>;
    if (typeof value !== "boolean") throw badRequest("The trip request is not valid: anotherCar must be true or false.", "invalid_body");
    request = rest;
  }
  const problem = schemaProblem("CreateTripRequest", request);
  if (problem !== null) throw badRequest(`The trip request is not valid: ${problem}.`, "invalid_body");
  const body = request as CreateTrip;
  // v0.18.224 (contract.json#airportPickup.validation): an airport point must be real and within 30 m; the server labels it.
  [body.pickup, body.dropoff] = (await resolveAirportPlaces(trx, [body.pickup, body.dropoff])) as [typeof body.pickup, typeof body.dropoff];
  const now = options.now;

  const quote = await trx.selectFrom("quotes").selectAll().where("quote_id", "=", body.quoteId).forUpdate().executeTakeFirst();
  if (quote === undefined || quote.rider_id !== riderId) throw new ApiError("not_found", "No such quote.", { reason: "quote_not_found" });
  // v0.18.186 (contract.json#upgradeWhileSearching): an upgrade price belongs to its searching trip; it books nothing.
  if ((quote as { upgrade_for_trip_id?: string | null }).upgrade_for_trip_id) throw new ApiError("not_found", "No such quote.", { reason: "quote_not_found" });
  // A later ride sent again after a lost answer is answered with the ride already booked. The rider row is locked first
  // (lock order quotes → riders, as below), so two at the same moment are one ride too.
  if (body.kind === "scheduled" && quote.kind === "scheduled" && !anotherCar) {
    await trx.selectFrom("riders").select("rider_id").where("rider_id", "=", riderId).forUpdate().executeTakeFirst();
    const first = await sameBookedRide(trx, riderId, quote.scheduled_at, body, now);
    if (first) {
      options.onAlreadyBooked?.();
      return first;
    }
  }
  if (quote.used_at !== null) throw new ApiError("conflict", "This price was already used for a ride.", { reason: "quote_used" });
  if (quote.expires_at.getTime() <= now.getTime()) throw new ApiError("conflict", "This price expired. Ask for a new one.", { reason: "quote_expired" });
  const quotedStops = (quote.stops as Place[]) ?? [];
  const samePickup = samePlace(quote.pickup as Place, body.pickup);
  const restMatches =
    quote.category_id === body.categoryId &&
    quote.kind === body.kind &&
    samePlace(quote.dropoff as Place, body.dropoff) &&
    quotedStops.length === body.stops.length &&
    quotedStops.every((stop, i) => samePlace(stop, body.stops[i]!)) &&
    // §3.5: the fixed route repeats the quote's (v0.7.1: the airport zones are the server's, seats are never sent).
    sameExtras(quote.price_extras, request as Record<string, unknown>);
  if (asksSeatOutsideChildSeat(request as Record<string, unknown>, body.categoryId)) throw badRequest(`${body.categoryId} has no child seat; book Child Seat.`, "seat_not_offered");
  if (!restMatches) throw badRequest("The ride does not match its price. Ask for a new one.", "quote_mismatch");
  // v0.18.222 amended 2026-12-14 (contract.json#pickupLock.circle.booking; owner order "a circle of 300 meters"): a pin
  // moved within the quote's circle, in the same price area, books THIS quote at its money (never more, no routing call)
  // and the trip's pickup is the final pin. Anything else that only differs in the pickup is quote_mismatch as before,
  // with the pickupLock detail, so the app asks a new price.
  if (!samePickup) await checkPickupCircle(trx, quote, body);
  // v0.18.174 (contract.json#priceChangeAsk): any rise over the agreed price is asked (409 price_changed_ask), a drop
  // books silently; the fare below stays quote.total_minor (the fresh server row).
  await checkPriceChange(trx, riderId, quote, body);
  // v0.18.9 (contract.json#onTrip.maxStops): the zone's max now (an admin may have lowered it since the quote).
  await checkMaxStops(trx, quote.zone_id, body.stops.length);
  // v0.18.44 §67 (contract.json#sameAddress): the zone's minTripMeters now (an admin may have raised it since the quote).
  await checkMinTripLive(trx, quote.zone_id, body);
  // v0.18.10 (contract.json#finish.paymentMethods.booking): off in the zone's admin settings, coming soon (the server does
  // not take it yet) or not a method at all, each with its own reason; never a silent fail.
  await checkPaymentMethod(trx, quote.zone_id, body.paymentMethod, options.paymentMethods, { business: (request as { rideProfile?: unknown }).rideProfile === "business", ride: { kind: body.kind } });
  // v0.18.227 BUSINESS-ALL-METHODS (contract.json#cardPayments.businessProfile, owner 2026-12-15 option A): a business
  // ride pays with every zone method, pay in car and the wallet included (checkPaymentMethod above applies as for a
  // personal one). business_profile_card_only (Fable 2 M4, cardPayments.businessProfileBefore) is not sent any more.
  const business = (request as { rideProfile?: unknown }).rideProfile === "business";
  // v0.11.0 §20: a zone closed since the quote takes no new rides ("Movera isn't here yet").
  const zoneRow = await trx.selectFrom("zones").select("open").where("zone_id", "=", quote.zone_id).executeTakeFirst();
  if (zoneRow?.open !== true) throw new ApiError("forbidden", "Movera is not available here yet.", { reason: "service_not_available" });
  // v0.18.154 P16c (contract.json#appUpdate.server): an Android / iOS rider app below the zone's minimum books nothing (426).
  await refuseOldApp(trx, "rider_app_config", [quote.zone_id], options.app);
  // v0.18.17 (contract.json#bookLater.window): the window again at booking (the quote may be minutes old).
  if (body.kind === "scheduled" && quote.scheduled_at) await checkWindow(trx, quote.zone_id, quote.scheduled_at, now);
  // v0.18.81 B1.34 (contract.json#bookLater.riderCap): a booked ride locks the rider row first, so two bookings of one
  // rider at the same moment are counted one after the other (lock order quotes → riders, as before).
  const riderRead = trx.selectFrom("riders").select(["status", "moderation_level", "moderation_reason", "moderation_until", "moderation_set_at", "pin_always"]).where("rider_id", "=", riderId);
  // v0.18.364: a ride now waits its turn for that row too, so a booked ride made at the same moment is seen below, and lets
  // it go at once (a lock taken after a savepoint ends with it): a ride that ends takes the promotion first and the rider's
  // row after it, so a booking that keeps this row while it waits for the promotion (holdAtBooking) would be a deadlock.
  if (body.kind === "live") {
    await sql`SAVEPOINT rider_turn`.execute(trx);
    await trx.selectFrom("riders").select("rider_id").where("rider_id", "=", riderId).forNoKeyUpdate().execute();
    await sql`ROLLBACK TO SAVEPOINT rider_turn`.execute(trx);
  }
  const rider = await (body.kind === "scheduled" ? riderRead.forUpdate() : riderRead).executeTakeFirstOrThrow();
  // v0.18.39 A2: a pause that ended lets the rider book before the hourly sweep clears it.
  if (riderBlocked(rider, now)) throw suspendedError(rider);
  // v0.10.0 §19 Legal: terms never stop a booking while the terms block is off (owner 26 Dec 2026, legal/termsBlock.ts).
  if (!(await termsAccepted(trx, "rider", riderId, [quote.zone_id]))) throw new ApiError("conflict", "Accept the new terms first.", { reason: TERMS_REASON });
  // v0.18.81 B1.34 (owner Q94 "A) Yes", default 3): at most maxOpenPerRider booked rides that have not ended.
  if (body.kind === "scheduled") await checkOpenBookedCap(trx, riderId, quote.zone_id);

  // S5 J8 (contract v0.18.84 debtModel.maxRiderDebt, owner Q-S5-4 "Block only cash trip"): a pay-in-car booking while the
  // rider's debt in the trip's currency is at or above the country's Max rider debt is refused; card, Apple Pay and wallet
  // bookings stay allowed (the debt is added to that payment). Checked only here: fees of rides already running are saved.
  const debt = await riderDebt(trx, riderId, quote.currency);
  if (debt > 0 && body.paymentMethod === "cash") {
    const country = (await trx.selectFrom("zones").select("country").where("zone_id", "=", quote.zone_id).executeTakeFirstOrThrow()).country;
    const max = await maxRiderDebtOf(trx, country, quote.currency);
    if (max !== null && debt >= max.amountMinor) {
      throw new ApiError("conflict", "Trips paid in the car are paused until your unpaid fees are paid.", { reason: "rider_debt_above_max", details: [`debt:${debt} ${quote.currency}`, `max:${max.amountMinor} ${quote.currency}`] });
    }
  }
  // v0.18.364 (bookLater.oneRideAtATime, owner 2 Jan 2027 "one at a time"): exactly while GET /rider/trips/active names a ride,
  // before anything is held or written. A ride now that is just ending is answered here too: waiting for it at the insert
  // below while this transaction has the promotion's row would be a deadlock (the end of a ride takes it after the trip).
  if (body.kind === "live" && (await activeTrip(trx, riderId))) throw rideGoing();
  const tripId = newId("trp", now.getTime());
  const driverEarnings = Number(quote.driver_earnings_minor);
  // v0.8.0 (contract.json#bookingSnapshot): the trip keeps every rule of booking time; v0.18.8 also the zone's PIN switch.
  const zoneRules = await bookingRulesFor(trx, quote.zone_id, body.kind, body.categoryId, await quotedPricing(trx, quote), debt > 0 ? true : body.walletFirst);
  // v0.18.175 (contract.json#pinPerZone.bookingRule): the zone's PIN switch OR the rider's own "PIN on all my rides",
  // read now (the rider row above, same transaction); a later change of either never changes this trip.
  const bookingRules = withRiderPin(zoneRules, rider.pin_always === true);
  // S5 J8 (debtModel.walletSwitch, owner Q-M1): while the rider owes in the trip's currency, walletFirst false is ignored.
  // v0.18.33 (fix job 5 R29, contract.json#afterTestRules.walletFirst): the wallet pays first from booking on — the part
  // of the fare the balance in the trip's currency covers is reserved now (worked out again at boarding).
  const walletApplied = bookingRules.walletFirst ? await walletCovers(trx, riderId, quote.currency, Number(quote.total_minor)) : 0;
  // v0.18.213 (contract.json#promotions.counting): the quote's discount is held now (null: none, today's booking).
  const discountedLines = await holdAtBooking(trx, { quote, tripId, riderId, paymentMethod: body.paymentMethod, now, contractVersion: options.contractVersion });
  try {
    await trx
      .insertInto("trips")
      .values({
        trip_id: tripId,
        rider_id: riderId,
        driver_id: null,
        vehicle_id: null,
        zone_id: quote.zone_id,
        kind: body.kind,
        category_id: body.categoryId,
        status: "quoted",
        ended_by_command: null,
        scheduled_at: quote.scheduled_at,
        accepted_at: null,
        search_started_at: null,
        // 2026-12-14 (pickupLock.circle.booking): the final pin (the quote's own pickup when it was not moved).
        pickup: JSON.stringify(samePickup ? quote.pickup : body.pickup),
        dropoff: JSON.stringify(quote.dropoff),
        stops: JSON.stringify(quotedStops),
        quote_id: quote.quote_id,
        quote_expires_at: quote.expires_at,
        currency: quote.currency,
        fare_minor: quote.total_minor,
        fare_lines: discountedLines ?? JSON.stringify(quote.fare_lines),
        booked_fare_minor: quote.total_minor,
        driver_earnings_minor: driverEarnings,
        commission_minor: commissionOf(Number(quote.total_minor), quote.fare_lines, driverEarnings, 0, 0),
        payment_method: body.paymentMethod,
        payment_method_id: body.paymentMethodId ?? null,
        ride_profile: business ? "business" : null,
        payment_status: null,
        wallet_applied_minor: walletApplied,
        waiting: null,
        cancellation: null,
        distance_meters: quote.distance_meters,
        duration_seconds: quote.duration_seconds,
        route_polyline: quote.route_polyline ?? null,
        // v0.18.171 (contract.json#googleRoadLines.calls): the quote's Google call counts as the trip's first.
        google_route_calls: quote.route_source === "google" ? 1 : 0,
        surge_multiplier: quote.surge_multiplier,
        price_extras: JSON.stringify(quote.price_extras ?? {}),
        pricing_version: quote.pricing_version,
        pricing_scope: quote.pricing_scope,
        // v0.8.0 (contract.json#bookingSnapshot): the trip keeps every rule of booking time.
        booking_rules: JSON.stringify(bookingRules),
        // v0.18.8 (contract.json#arrivedWaiting.pin): a 4-digit PIN the rider tells the driver before Start, when the zone asks for one.
        pin_required: bookingRules.pin.required,
        pickup_pin: bookingRules.pin.required ? newPin() : null,
        notes: body.notes ?? null,
        guest_name: guest.value,
        created_at: now,
        updated_at: now,
      })
      .execute();
  } catch (error) {
    if ((error as { constraint?: string }).constraint === "trips_one_live_per_rider") {
      throw rideGoing();
    }
    throw error;
  }
  // v0.18.223 (contract.json#cardPayments.hold): a card / Apple Pay ride (now or booked) is HELD now, never captured at
  // booking; a refused card is 402 payment_declined and this whole booking rolls back (nothing is booked).
  const heldIntent = await cardHoldAtBooking(trx, { tripId, riderId, zoneId: quote.zone_id, method: body.paymentMethod, paymentMethodId: body.paymentMethodId ?? null, walletAgreement: body.walletAgreement, currency: quote.currency, amountMinor: Math.max(0, Number(quote.total_minor) - walletApplied - (discountedLines === null ? 0 : quoteDiscountMinor(quote))) }, now, options.placedHold, options.pool);
  // Fable 2026-12-14 (2): any error after the hold rolls the booking back; the hold is cancelled at once (and the orphan
  // sweep cancels one whose transaction failed later, at commit).
  try {
    await trx.updateTable("quotes").set({ used_at: now }).where("quote_id", "=", quote.quote_id).execute();

    let trip = await trx.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    trip = await applyCommand(trx, trip, { command: "request", actor: "rider", now });
    if (trip.kind === "live") {
      trip = await applyCommand(trx, trip, { command: "start_search", actor: "system", now, set: { search_started_at: now } });
      await startSearch(trx, trip, now);
    } else {
      // v0.18.17 (contract.json#bookLater.plan): now-mode searches at once, list-mode goes on Scheduled rides + notice.
      trip = await planBookedRide(trx, trip, now);
    }
    return trip;
  } catch (error) {
    if (heldIntent && heldIntent !== options.placedHold?.intentId) await cancelHoldQuietly(heldIntent);
    throw error;
  }
}

export async function getTrip(ex: Executor, tripId: string, who: MessageWho, now: Date = new Date()): Promise<Record<string, unknown>> {
  const trip = await readOwnTrip(ex, tripId, who);
  // Step 25 (Q34): an admin reads a trip (and its live events) only with trips.read and the trip's zone.
  assertAdminTripScope(who, trip, "trips.read");
  // v0.18.113 BQ-S13 (contract.json#inAppCalls.callOpenUntil): the call window after a completed drop-off.
  const out = await withDriverPosition(ex, trip, await withCallOpenUntil(ex, trip, await withHoldSum(ex, tripProjection(trip, who.actor, { now, routeLine: who.actor === "rider", leg: true }))), now);
  // v0.18.252 (inAppCalls.callsOn): the rider's and the driver's read say whether calls are on in the trip's zone.
  if (who.actor === "rider" || who.actor === "driver") Object.assign(out, await withCallsOn(ex, trip, {}));
  // Contract 0.18.247 (Fable 1): what a card would hold if she moved the ride to it now; her own read only.
  const hold = who.actor === "rider" ? await switchCardHoldOf(ex, trip) : null;
  // Contract 0.18.252 (owner decision 122): a booked card ride whose new hold was refused; rider and admin, never the driver.
  const renewal = who.actor === "rider" || who.actor === "admin" ? await cardRenewalOf(ex, trip) : null;
  return { ...out, ...(hold ? { switchCardHold: { amount: hold } } : {}), ...(renewal ? { cardRenewal: renewal } : {}) };
}

/**
 * TripProjection.driverLocation and etaSeconds (contract §2) on a read of the trip: the driver's last fix while the
 * trip has a driver and goes on (the rider's map follows the car; the rider app's Ride check watches the route),
 * and, once the trip has ended, the fix from before the end, which is where the car stopped (Ride check measures
 * it against the drop-off). A fix from after the end is the driver's own business and is never sent. The ETA is
 * the road distance to the pickup (before boarding) or to the drop-off (on board) at dispatch's pickup speed.
 */
export async function withDriverPosition(ex: Executor, trip: TripRow, projection: Record<string, unknown>, now: Date = new Date()): Promise<Record<string, unknown>> {
  if (!trip.driver_id) return projection;
  // Owner D (v0.18.19): no driver position for the rider while a driver only holds the booked ride.
  if (trip.kind === "scheduled" && trip.status === "accepted" && projection["driverAssigned"] === true) return projection;
  const fix = await ex.selectFrom("driver_locations").selectAll().where("driver_id", "=", trip.driver_id).executeTakeFirst();
  if (fix === undefined) return projection;
  const over = TERMINAL.has(trip.status as TripStatus);
  if (over && (trip.ended_at === null || fix.measured_at.getTime() > trip.ended_at.getTime())) return projection;
  const out: Record<string, unknown> = { ...projection, driverLocation: fixView(fix) };
  // v0.18.33 (owner Q1 2026-11-05): a trip queued behind the driver's current one shows the TOTAL time to arrive: the
  // drive to the current drop-off and then on to this pickup (straight-line estimates, contract.json#dispatch.eta).
  if (trip.next_after_trip_id) {
    const current = await ex.selectFrom("trips").select("dropoff").where("trip_id", "=", trip.next_after_trip_id).executeTakeFirst();
    if (current) {
      const first = estimateEta(fix, current.dropoff as Place, "pickup", now);
      const second = estimateEta(current.dropoff as Place, trip.pickup as Place, "pickup", now);
      const total = { ...second, etaSeconds: first.etaSeconds + second.etaSeconds, distanceMeters: first.distanceMeters + second.distanceMeters };
      return { ...out, eta: total, etaSeconds: total.etaSeconds };
    }
  }
  // v0.18.7 (Q4): the server's road-route ETA while fresh, else the straight-line estimate; the same for every viewer.
  const eta = etaForRead(trip, fix, now);
  if (eta !== null) Object.assign(out, { eta, etaSeconds: eta.etaSeconds });
  return out;
}

/**
 * v0.18.7 (contract.json#pickupWaiting.pickupMove, owner status item 4 and note check "200 m default, admin can change"):
 * PATCH /trips/{tripId} { expectedVersion, pickup }. The straight-line distance from the BOOKED pickup to the new one may
 * not pass the zone's booking.maxPickupMoveMeters (kept on the trip at booking; the zone's live driver document for an
 * older trip). Allowed while requested, searching, offered, accepted or driver_to_pickup; the driver at the pickup
 * fixes it. Version + 1 and one pickup_moved event with the projection; the fare does not change.
 */
const PICKUP_MOVE_STATUSES: ReadonlySet<string> = new Set((contract as unknown as { pickupWaiting: { pickupMove: { allowedStatuses: string[] } } }).pickupWaiting.pickupMove.allowedStatuses);

/** How far the new pickup is from the booked one, and the most it may be. */
async function pickupMoveOf(ex: Executor, trip: TripRow, pickup: Place): Promise<{ booked: Place; meters: number; maxMeters: number }> {
  const kept = (trip.booking_rules as { maxPickupMoveMeters?: number } | null)?.maxPickupMoveMeters;
  const maxMeters = typeof kept === "number" ? kept : await pickupMoveLimitOf(ex, trip.zone_id);
  const booked = (trip.booked_pickup ?? trip.pickup) as Place;
  return { booked, meters: Math.round(haversineKm(booked, pickup) * 1000), maxMeters };
}

/**
 * Before movePickup, with no transaction and no lock: the ride's road line from the new pickup. Null for a move that
 * movePickup will refuse or has already made (it says so itself), and when there is no new road: the pickup still moves.
 */
export async function prepareMovedPickup(db: Db, riderId: string, tripId: string, body: unknown, now: Date, traffic: Router | undefined): Promise<MovedLine | null> {
  if (traffic === undefined || schemaProblem("UpdateTripRequest", body) !== null) return null;
  const { expectedVersion, pickup } = body as { expectedVersion: number; pickup?: Place };
  if (pickup === undefined) return null;
  try {
    const trip = await db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).where("rider_id", "=", riderId).where("version", "=", expectedVersion).executeTakeFirst();
    if (trip === undefined || !PICKUP_MOVE_STATUSES.has(trip.status)) return null;
    const { meters, maxMeters } = await pickupMoveOf(db, trip, pickup);
    return meters > maxMeters ? null : await movedLine(db, trip, pickup, now, traffic);
  } catch (error) {
    // The line is a picture on the map: it never stops the move.
    console.warn(JSON.stringify({ msg: "moved pickup: no new road line", tripId, error: (error as Error).message.slice(0, 200) }));
    return null;
  }
}

export async function movePickup(trx: Trx, riderId: string, tripId: string, body: unknown, now: Date, line: MovedLine | null = null): Promise<TripRow> {
  // Another rider's trip is 404 before anything about the body is said (route matrix, §3).
  const trip = await lockOwnTrip(trx, tripId, { actor: "rider", subjectId: riderId });
  const problem = schemaProblem("UpdateTripRequest", body);
  if (problem !== null) throw badRequest(`The request is not valid: ${problem}.`, "invalid_body");
  const update = body as { expectedVersion: number; pickup?: Place; dropoff?: unknown; stops?: unknown; routeQuoteId?: unknown; paymentMethod?: unknown; paymentMethodId?: unknown };
  if (update.dropoff !== undefined || update.stops !== undefined || update.routeQuoteId !== undefined || update.paymentMethod !== undefined || update.paymentMethodId !== undefined) {
    // v0.18.9: a destination / stops change goes through POST /trips/{tripId}/route-quote and PATCH { routeQuoteId }.
    throw badRequest("Send the new route as a route quote first (POST /trips/{tripId}/route-quote), then PATCH with routeQuoteId only.", "route_change_not_available");
  }
  if (update.pickup === undefined) throw badRequest("Nothing to change: send pickup.", "nothing_to_change");
  expectVersion(trip, update.expectedVersion, "rider");
  if (!PICKUP_MOVE_STATUSES.has(trip.status)) {
    throw new ApiError("invalid_transition", "The driver is already there; the pickup cannot be moved.", { reason: "pickup_fixed_after_arrival", projection: tripProjection(trip, "rider") });
  }
  const { booked, meters, maxMeters } = await pickupMoveOf(trx, trip, update.pickup);
  if (meters > maxMeters) {
    throw new ApiError("invalid_request", `The pickup can be moved at most ${maxMeters} m; cancel and book again for another place.`, { reason: "pickup_move_too_far", details: [`maxMeters=${maxMeters}`, `meters=${meters}`] });
  }
  // Only the server names a terminal (contract.json#airportPickup.trip), on a moved pickup as on a booking.
  const pickup = await namedOnTrip(trx, update.pickup, trip.pickup as Place);
  const version = trip.version + 1;
  // The road and the arrival time were for the pickup before this move; the next ask or tick makes new ones. The trip's
  // count of Google calls (google_route_calls) stays, so its limit holds over all moves.
  await trx
    .updateTable("trips")
    .set({ pickup: JSON.stringify(pickup), booked_pickup: JSON.stringify(booked), eta_route: null, eta: null, ...(line?.version === trip.version ? { route_polyline: line.polyline } : {}), version, updated_at: now })
    .where("trip_id", "=", tripId)
    .execute();
  const updated = await trx.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  const sequence = Number(updated.sequence) + 1;
  await appendTripEvent(trx, { tripId, kind: "pickup_moved", version, occurredAt: now, projection: tripProjection(updated, "admin", { forEvent: true, sequence, now }) });
  // Row LIVE-11 (M8b, choice 1): the admin's live line publishes only status, driver, zone and payment changes by trigger
  // (migrations/0067); a moved pickup is told here, in the same transaction, as the trip.changed the admin page reads.
  await sql`SELECT admin_live_publish('trip.changed', ${tripId}, ${updated.zone_id})`.execute(trx);
  return { ...updated, sequence: String(sequence) };
}

/**
 * Fable 1, 2026-12-22: the hold before a raise is asked for an app that shows the bank's answers there (contract 0.18.245).
 * An older app raises as before.
 */
export const RAISE_HOLD_SINCE = "0.18.245";
export const asksRaiseHold = (contractVersion: unknown): boolean => contractAtLeast(contractVersion, RAISE_HOLD_SINCE);
type RaiseBody = { expectedVersion: number; increase: { amountMinor: number; currency: string } };

/** What a raise makes of the price, or why it is not allowed (contract.json#dispatch.raisePrice). */
async function raisedPrice(ex: Executor, trip: TripRow, body: RaiseBody) {
  if (nextStatus(trip.status as never, "raise_price", "rider", trip.kind) === null) {
    throw new ApiError("invalid_transition", `A rider cannot raise the offer of a trip that is ${trip.status}.`, { projection: tripProjection(trip, "rider") });
  }
  const increase = body.increase;
  if (increase.currency !== trip.currency) throw badRequest(`The raise must be in ${trip.currency}.`, "currency_mismatch");
  if (increase.amountMinor <= 0) throw badRequest("The raise must be more than nothing.", "increase_not_positive");
  const fareMinor = Number(trip.fare_minor) + increase.amountMinor;
  const booked = Number(trip.booked_fare_minor);
  // contract.json#dispatch.raisePrice (owner decision 25; v0.18.6 G4-E4: per zone, DispatchDocument.raisePrice.maxFactor,
  // default 2): the new fare may not pass maxFactor × the quoted fare.
  const maxFactor = await raiseMaxFactor(ex, trip.zone_id);
  if (fareMinor > booked * maxFactor) {
    throw badRequest(`The fare can be raised to at most ${maxFactor} times the quoted price.`, "raise_too_high");
  }
  return { increase, fareMinor, lines: [...((trip.fare_lines as Array<{ code: string; amount: unknown }>) ?? []), { code: "rider_raise", amount: increase }] };
}

/**
 * Payment audit 2b: the card step of a raise, with no transaction open. A raise that is not allowed (or a trip that moved)
 * asks the bank nothing: the transaction gives that answer.
 */
export async function prepareRaise(db: Db, riderId: string, tripId: string, body: RaiseBody, now: Date): Promise<PreparedExtra | null> {
  if (schemaProblem("RaisePriceCommand", body) !== null) return null;
  const trip = await readOwnTrip(db, tripId, { actor: "rider", subjectId: riderId });
  if (trip.version !== body.expectedVersion || !isCardMethod(trip.payment_method)) return null;
  let to: Awaited<ReturnType<typeof raisedPrice>>;
  try {
    to = await raisedPrice(db, trip, body);
  } catch (error) {
    if (error instanceof ApiError) return null;
    throw error;
  }
  return prepareRaiseHold(db, trip, to.fareMinor, to.lines, now);
}

/**
 * The rider raises their offer while the search is on (contract v0.5.5, §3.6, owner decision 25): the fare grows by the
 * increase as a `rider_raise` line and the whole raise goes to the driver (Movera's share is unchanged), so the drivers
 * see a better price, not Movera. Open offers are withdrawn and a new search starts in which the drivers who already
 * declined are asked again, since the price they said no to is gone.
 */
export async function raisePrice(trx: Trx, riderId: string, tripId: string, body: RaiseBody, now: Date, hold: { asked: boolean; placed: PreparedExtra | null } = { asked: false, placed: null }): Promise<TripRow> {
  const problem = schemaProblem("RaisePriceCommand", body);
  if (problem !== null) throw badRequest(`The request is not valid: ${problem}.`, "invalid_body");
  const trip = await lockOwnTrip(trx, tripId, { actor: "rider", subjectId: riderId });
  expectVersion(trip, body.expectedVersion, "rider");
  const { increase, fareMinor, lines } = await raisedPrice(trx, trip, body);
  // Payment audit 2b: a card ride's extra hold, placed before this transaction, is recorded with the raise.
  if (hold.asked) await extraHoldForChange(trx, trip, { total_minor: fareMinor, fare_lines: lines }, `raise:${fareMinor}`, now, hold.placed);
  // The offers out there carry the old price: withdrawn, and the drivers who declined it may be asked again.
  await stopSearch(trx, trip, now);
  await trx.updateTable("searches").set({ state: sql`state - 'asked'` }).where("trip_id", "=", tripId).execute();
  const raised = await applyCommand(trx, trip, {
    command: "raise_price",
    actor: "rider",
    now,
    set: {
      fare_minor: fareMinor,
      fare_lines: JSON.stringify(lines),
      driver_earnings_minor: Number(trip.driver_earnings_minor ?? 0) + increase.amountMinor,
      search_step: null,
      search_started_at: now,
    },
  });
  await startSearch(trx, raised, now);
  return raised;
}

/** The rider's cancel (contract §3): free before a driver accepted; after that the fee rules apply (§3, §5). */
export async function riderCancel(
  trx: Trx,
  riderId: string,
  tripId: string,
  body: { expectedVersion: number; reasonCode: string; note?: string; shownFee?: RiderFee["fee"] },
  now: Date,
): Promise<TripRow> {
  if (!RIDER_REASONS.includes(body.reasonCode)) throw badRequest(`${body.reasonCode} is not a rider cancel reason.`, "invalid_reason_code");
  const trip = await lockOwnTrip(trx, tripId, { actor: "rider", subjectId: riderId });
  expectVersion(trip, body.expectedVersion, "rider");
  // Only a row of the transition table may charge; anything else is refused by applyCommand below.
  const charged = nextStatus(trip.status as never, "cancel", "rider", trip.kind) === null ? null : await riderCancelFee(trx, trip, now);
  // v0.18.358 (contract.json#priceDisplay.cancelPreview.shownFee): never more than the fee the rider was shown.
  if (charged && body.shownFee) expectShownFee(trip, charged, body.shownFee, now);
  // v0.18.7 (Q2, Q6): feeKind says which rule charged (a cancel after the driver arrived may count as a no-show) and
  // driverShare is the driver's part, so both apps show the amount at once.
  const cancellation = {
    actor: "rider",
    reasonCode: body.reasonCode,
    at: now.toISOString(),
    fee: charged?.fee ?? null,
    ...(charged ? { feeStatus: "owed", feeKind: charged.kind, driverShare: { amountMinor: feeSplit(charged.fee, await riderFeeSharePct(trx, trip, charged.kind)).driver, currency: charged.fee.currency } } : {}),
    ...(body.note ? { note: body.note } : {}),
  };
  // The fee is the trip's money in the same change, so the one trip_projection event shows it (§4).
  const money = charged ? await riderFeeColumns(trx, trip, charged) : FREE_END_COLUMNS;
  // S5 J6 (owner 2026-11-13): an end without a paid ride follows only the cancel-fee rules; the admin's change is dropped.
  const cancelled = await applyCommand(trx, trip, { command: "cancel", actor: "rider", now, set: { ...money, cancellation: JSON.stringify(cancellation), ended_by_command: "cancel", ended_at: now, search_step: null, driver_adjustments_minor: 0 } });
  // v0.18.226 (contract.json#sellerDetails.invoice.snapshot): the seller snapshot, in the ending transaction.
  await guardSellerSnapshot(trx, cancelled, now);
  await stopSearch(trx, cancelled, now);
  await afterRiderCancel(trx, trip, cancelled, charged, now);
  // A card fee is marked paid by card in afterRiderCancel (chargeRiderFee): the answer shows the row as it is now.
  return trx.selectFrom("trips").selectAll().where("trip_id", "=", cancelled.trip_id).executeTakeFirstOrThrow();
}

/** POST /trips/{id}/cancel-reason (v0.4.4): the reason after a cancel-first; no version change, no event. */
export async function setCancelReason(trx: Trx, riderId: string, tripId: string, body: { reasonCode: string; note?: string }): Promise<TripRow> {
  if (!RIDER_REASONS.includes(body.reasonCode)) throw badRequest(`${body.reasonCode} is not a rider cancel reason.`, "invalid_reason_code");
  const trip = await lockOwnTrip(trx, tripId, { actor: "rider", subjectId: riderId });
  const cancellation = trip.cancellation as { actor?: string; reasonCode?: string } | null;
  if (trip.status !== "cancelled_by_rider" || cancellation?.reasonCode !== "something_else") {
    throw new ApiError("invalid_transition", "The reason can only be told once, after a cancel.", { projection: tripProjection(trip, "rider") });
  }
  const next = { ...cancellation, reasonCode: body.reasonCode, ...(body.note ? { note: body.note } : {}) };
  await trx.updateTable("trips").set({ cancellation: JSON.stringify(next) }).where("trip_id", "=", tripId).execute();
  return { ...trip, cancellation: next };
}

/**
 * POST /trips/{tripId}/on-the-way (contract v0.5.4, §4): the rider's "I'm on the way" reaches the driver as a
 * rider_on_the_way event with the current projection. Not a lifecycle change: status and version stay.
 */
const ON_THE_WAY_FROM = new Set(["accepted", "driver_to_pickup", "arrived"]);
export async function riderOnTheWay(trx: Trx, riderId: string, tripId: string, now: Date): Promise<TripRow> {
  const trip = await lockOwnTrip(trx, tripId, { actor: "rider", subjectId: riderId });
  if (!ON_THE_WAY_FROM.has(trip.status)) {
    throw new ApiError("invalid_transition", "You can tell the driver once a driver is on the way.", { projection: tripProjection(trip, "rider") });
  }
  await appendTripEvent(trx, { tripId, kind: "rider_on_the_way", version: trip.version, occurredAt: now, projection: tripProjection(trip, "admin", { forEvent: true, sequence: Number(trip.sequence) + 1 }) });
  // v0.18.56 §78 (chat.onTheWay, owner g9 Q4): also one chat message in the driver's language, once per trip.
  await writeAutoMessage(trx, trip, "on_my_way", now);
  return trx.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
}

const NOT_OVER = [...TERMINAL];
/** v0.18.152 (bookedRideSeen.searchSeen): a booked trip being searched or just accepted. */
const SEARCH_SEEN = ["searching", "offered", "accepted"] as const;

/**
 * GET /rider/trips/active: the rider's live trip that is not over (204 when none). `goingOnly` (contract 0.18.235, a
 * blocked rider): only a ride that is going, never a booked one whose driver is not on the way.
 */
export async function activeTrip(ex: Executor, riderId: string, goingOnly = false): Promise<TripRow | undefined> {
  const live = await ex
    .selectFrom("trips")
    .selectAll()
    .where("rider_id", "=", riderId)
    .where("kind", "=", "live")
    .where("status", "not in", NOT_OVER)
    .$if(goingOnly, (q) => q.where(RIDE_GOING))
    .orderBy("created_at", "desc")
    .executeTakeFirst();
  // v0.18.32 (contract.json#bookedRideSeen.liveWins, owner Q1 "Live ride + banner"): a live trip stays on screen.
  if (live !== undefined) return live;
  return goingBookedRide(ex, riderId, goingOnly);
}

/**
 * The rider's booked ride that is going, as GET /rider/trips/active names it. POST /trips refuses a ride now with the same
 * answer (v0.18.364, contract.json#bookLater.oneRideAtATime), so the app always finds the ride it is told about.
 */
async function goingBookedRide(ex: Executor, riderId: string, goingOnly = false): Promise<TripRow | undefined> {
  // v0.18.32 (bookedRideSeen.activeTrip, owner fix-plan Q5 + Q2): a booked trip is a regular ride once its driver
  // started driving to the pickup, and stays one while a new driver is found after a give-back.
  // v0.18.152 (bookedRideSeen.searchSeen, owner 2026-11-21 (A)): also from its search on (searching, offered, accepted)
  // when no list driver holds it or ever held it; a ride a list driver gave back before driving stays hidden (owner Q2).
  return ex
    .selectFrom("trips")
    .selectAll()
    .where("rider_id", "=", riderId)
    .where("kind", "=", "scheduled")
    .where("status", "not in", NOT_OVER)
    .where((eb) =>
      eb.or([
        eb.exists(eb.selectFrom("trip_events as e").select(sql.lit(1).as("one")).whereRef("e.trip_id", "=", "trips.trip_id").where(sql<string>`e.projection->>'status'`, "=", "driver_to_pickup")),
        eb.and([eb("status", "in", SEARCH_SEEN), sql<boolean>`NOT ${LIST_HELD}`]),
      ]),
    )
    .$if(goingOnly, (q) => q.where(RIDE_GOING))
    .orderBy("scheduled_at", "asc")
    .executeTakeFirst();
}

/** GET /rider/trips: newest first, cursor = (createdAt, tripId). */
export async function riderTrips(
  ex: Executor,
  riderId: string,
  input: { cursor?: string; limit: number; statuses?: string[]; kind?: string; from?: string; to?: string; bookedOnly?: boolean },
): Promise<{ items: Record<string, unknown>[]; nextCursor: string | null }> {
  let query = ex.selectFrom("trips").selectAll().where("rider_id", "=", riderId);
  // v0.18.246 (limitedSession.bookedRide.list): a blocked rider sees their booked rides that have not started, no history.
  if (input.bookedOnly) query = query.where(BOOKED_NOT_STARTED);
  if (input.statuses?.length) query = query.where("status", "in", input.statuses);
  if (input.kind) query = query.where("kind", "=", input.kind as "live" | "scheduled");
  if (input.from) query = query.where("created_at", ">=", new Date(input.from));
  if (input.to) query = query.where("created_at", "<", new Date(input.to));
  if (input.cursor) {
    const [at, id] = Buffer.from(input.cursor, "base64url").toString("utf8").split("|");
    if (!at || !id || Number.isNaN(Date.parse(at))) throw badRequest("The cursor is not valid.", "invalid_cursor");
    query = query.where(sql<boolean>`(created_at, trip_id) < (${new Date(at)}, ${id})`);
  }
  const rows = await query.orderBy("created_at", "desc").orderBy("trip_id", "desc").limit(input.limit + 1).execute();
  const page = rows.slice(0, input.limit);
  const last = page[page.length - 1];
  // v0.18.113 BQ-S13: each completed item carries callOpenUntil (call settings read once per zone of the page).
  const callSettings = new Map<string, Promise<CallSettings>>();
  // Decision 122 repair (TripProjection.cardRenewal): on the list too, one read for the page.
  const renewals = await cardRenewalsOf(ex, page);
  return {
    items: await Promise.all(page.map(async (row) => {
      const item = await withCallOpenUntil(ex, row, await withHoldSum(ex, tripProjection(row, "rider")), callSettings);
      const renewal = renewals.get(row.trip_id);
      return renewal ? { ...item, cardRenewal: renewal } : item;
    })),
    nextCursor: rows.length > input.limit && last ? Buffer.from(`${last.created_at.toISOString()}|${last.trip_id}`).toString("base64url") : null,
  };
}

export const viewerFor = (actor: string): Viewer => (actor === "rider" || actor === "driver" ? actor : "admin");
