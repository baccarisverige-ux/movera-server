import { contract } from "../contract/contract.js";
import { schemaProblem } from "../contract/schemas.js";
import { liveDocument, standardKey } from "../config/service.js";
import type { Executor, Trx } from "../db/db.js";
import { appendTripEvent, lockTrip, type TripRow } from "../db/tripLog.js";
import { ApiError, badRequest } from "../http/errors.js";
import { adminCoversZone, type Principal } from "../auth/guard.js";
import { audit } from "../admin/audit.js";
import { resumTripDay } from "../admin/kpis.js";
import { noticeTexts } from "../notifications/noticeTexts.js";
import { notify } from "../notifications/service.js";
import { debtOf } from "../rules/commission.js";
import { moneyText, type CurrencyCode } from "../rules/money.js";
import { expectVersion, lockOwnTrip, readOwnTrip, touchTrip } from "./commands.js";
import { debtPaidEnd, driverTotalOf, endInfoOf, tripProjection } from "./projection.js";
import { credit } from "./ride.js";
import { noticeLanguage, type Lang } from "../notifications/noticeLanguage.js";
import { CARD_METHODS, cardSettingsOf, isCardMethod, laterRideRefuses, type RideAsk } from "../payments/cardZone.js";
import { APP_METHODS, appMethodServed, appSwitchesOf, isAppMethod } from "../payments/appMethods.js";
import { tripCardShown } from "../payments/rideCard.js";
import { cardReceiptFields } from "../payments/cardOnReceipt.js";
import { invoiceFacts } from "../finance/invoices.js";
import { maskTripPlaces } from "./ride/driverPlaceMask.js";
import { DRIVER_HISTORY_STATUSES } from "./ride/history.js";

/**
 * v0.18.10 (driver group 8 "Finish & cash", contract.json#finish, CONTRACT.md §36): which payment methods a zone offers
 * and the server takes, the rider's tip (100 % to the driver), receipts and their resend, the admin's change of the
 * driver's pay on a trip.
 */

type Money = { amountMinor: number; currency: string };

const C = contract as unknown as {
  zonePaymentMethods: { values: string[] };
  configDefaults: { driverPayChangeMax: Record<string, Money>; countries: Record<string, { tips?: Money[] }>; tipRules: { cashAfterTrip: boolean; cashInCarMinutes: number; customAmount: boolean; customMax: Record<string, Money> } };
  finish: { receipt: { texts: Record<string, Record<string, string>> }; driverMoney: { texts: Record<string, Record<string, string>> } };
};
/** The methods a country may offer at all (cash, card, apple_pay, google_pay: v0.18.223 cardPayments.googlePay). */
export const ZONE_METHODS: readonly string[] = C.zonePaymentMethods.values;
const TEXTS_RECEIPT = C.finish.receipt.texts;
const TEXTS_MONEY = C.finish.driverMoney.texts;

/* ---------------------------------------------------------------- payment methods */

/**
 * v0.18.13 (audit M5): the methods this server has a payment company for. It grows when Movera connects one (card,
 * Apple Pay); it is not a deployment setting, so an admin switch is never silently overruled by the host's env.
 */
export const SERVER_PAYMENT_METHODS: readonly string[] = ["cash"];

/** What the server takes now: its own methods less the ones paused by the PAYMENT_METHODS_PAUSED kill-switch. */
export function supportedPaymentMethods(paused: readonly string[], warn: (message: string) => void = (m) => console.warn(m), cardReady = false): string[] {
  // Checker 2: cash ("Pay in car") can never be paused — riders would have no way to pay at all.
  if (paused.includes("cash")) warn("PAYMENT_METHODS_PAUSED lists cash; ignored (cash can never be paused).");
  // v0.18.223 (contract.json#cardPayments.served; RULED-HIDE-PAYMENTS fixed first): card and Apple Pay are taken only by a
  // server with Stripe card flows (cardReady), and even then only in a zone whose cardPayments.on is true (cardSettingsOf,
  // default OFF, never in a cash-only country). SERVER_PAYMENT_METHODS itself stays cash for every zone.
  const methods = cardReady ? [...SERVER_PAYMENT_METHODS, ...CARD_METHODS] : SERVER_PAYMENT_METHODS;
  return methods.filter((m) => m === "cash" || !paused.includes(m));
}

/** The admin's on list of a rider document (default: every method), in the admin's order, known methods only. */
export function adminMethodsOf(doc: unknown): string[] {
  const listed = (doc as { paymentMethods?: unknown } | null | undefined)?.paymentMethods;
  if (!Array.isArray(listed)) return [...ZONE_METHODS];
  return listed.filter((m): m is string => typeof m === "string" && ZONE_METHODS.includes(m)).filter((m, i, all) => all.indexOf(m) === i);
}

/** contract.json#finish.paymentMethods.served: { method, status } per method the admin turned on. */
export function paymentOptionsOf(doc: unknown, supported: readonly string[], country?: string | null, servedApp: readonly string[] = []) {
  // v0.18.223 (cardPayments.served): card / Apple Pay are listed only while the zone's switch is on (never greyed).
  const cardOn = cardSettingsOf(doc, country).on;
  // v0.18.229 (appPaymentMethods.served, K2c): the zone's own methods as before (an app method a stored list names is left
  // out), then the served app methods after them, in contract order, available (never coming_soon).
  const own = adminMethodsOf(doc)
    .filter((m) => !isAppMethod(m) && (!isCardMethod(m) || cardOn))
    .map((method) => ({ method, status: supported.includes(method) ? ("available" as const) : ("coming_soon" as const) }));
  return [...own, ...APP_METHODS.filter((m) => servedApp.includes(m)).map((method) => ({ method, status: "available" as const }))];
}

/** GET /rider/config, GET /driver/config: the served document with paymentOptions (card methods only while the zone switch is on). */
export function withPaymentOptions(document: Record<string, unknown>, supported: readonly string[], country?: string | null, servedApp: readonly string[] = []): Record<string, unknown> {
  // v0.18.229 (appPaymentMethods.served, K2c): the zone's own methods, then the served app methods in contract order (the
  // zone list is not a condition for them); an app method that is not served is in neither list.
  const methods = [...adminMethodsOf(document).filter((m) => !isAppMethod(m)), ...APP_METHODS.filter((m) => servedApp.includes(m))];
  return { ...document, paymentMethods: methods, paymentOptions: paymentOptionsOf(document, supported, country, servedApp), cardPayments: cardSettingsOf(document, country) };
}

/**
 * v0.18.229 (contract.json#appPaymentMethods.served): the app methods a zone serves now (contract order), from its rider
 * document's card switch, its country standard's switches and the server (Stripe card flows = a card method in
 * `supported`). K2c: the zone's own paymentMethods list is not a condition. An older rider app (newApp false:
 * X-Contract-Version missing or below 0.18.229, checked by the caller) is served none, and nothing is read.
 */
export async function servedAppMethods(ex: Executor, zone: { country: string; currency: string }, riderDoc: unknown, supported: readonly string[], newApp = true): Promise<string[]> {
  if (!newApp) return [];
  const cardOn = cardSettingsOf(riderDoc, zone.country).on;
  // Nothing to read when the zone's card switch is off or the server has no Stripe: none can be served.
  if (!cardOn || !supported.some(isCardMethod)) return [];
  const rules = await liveDocument(ex, "country_rules", standardKey(zone.country));
  const input = { switches: appSwitchesOf(rules?.document), country: zone.country, currency: zone.currency, cardOn, stripe: true };
  return APP_METHODS.filter((m) => appMethodServed(m, input));
}

/**
 * contract.json#finish.paymentMethods.booking: the reason a method cannot be used in a zone now, or null. Off in admin →
 * payment_method_off; on but not taken by the server → payment_method_coming_soon; anything else → not_available.
 */
export async function paymentMethodProblem(ex: Executor, zoneId: string, method: string, supported: readonly string[], options: { business?: boolean; ride?: RideAsk } = {}): Promise<string | null> {
  if (!ZONE_METHODS.includes(method)) return "payment_method_not_available";
  // v0.18.229 (appPaymentMethods.business): Klarna is for consumers only (owner 2026-12-15), told before "not served".
  if (method === "klarna" && options.business === true) return "payment_method_not_for_business";
  const doc = await liveDocument(ex, "rider_app_config", zoneId);
  // v0.18.229 (appPaymentMethods.booking): an app method that is not served (switch off, not supported, not ready, zone
  // card off, no Stripe; K2c: the zone's own list is not looked at) is payment_method_not_available, like any unknown method.
  if (isAppMethod(method)) {
    const zone = await ex.selectFrom("zones").select(["country", "currency"]).where("zone_id", "=", zoneId).executeTakeFirst();
    const served = zone ? await servedAppMethods(ex, zone, doc?.document, supported) : [];
    return served.includes(method) ? null : "payment_method_not_available";
  }
  if (!adminMethodsOf(doc?.document).includes(method)) return "payment_method_off";
  // v0.18.223 (cardPayments.served): the zone switch is off (default), or a cash-only country: not available here.
  if (isCardMethod(method)) {
    const zone = await ex.selectFrom("zones").select("country").where("zone_id", "=", zoneId).executeTakeFirst();
    if (!cardSettingsOf(doc?.document, zone?.country).on) return "payment_method_not_available";
    if (laterRideRefuses(options.ride, method)) return "payment_method_not_available";
  }
  if (!supported.includes(method)) return "payment_method_coming_soon";
  return null;
}

const METHOD_MESSAGES: Record<string, string> = {
  payment_method_off: "This payment method is not offered here. Choose another one.",
  payment_method_coming_soon: "This payment method is coming soon. Choose Pay in car.",
  payment_method_not_available: "This payment method cannot be used. Choose another one.",
  payment_method_not_for_business: "Klarna cannot be used for business rides. Choose another method.",
};

export async function checkPaymentMethod(ex: Executor, zoneId: string, method: string, supported: readonly string[], options: { business?: boolean; ride?: RideAsk } = {}): Promise<void> {
  const problem = await paymentMethodProblem(ex, zoneId, method, supported, options);
  if (problem !== null) throw badRequest(METHOD_MESSAGES[problem]!, problem);
}

/* ---------------------------------------------------------------- tips */

/** The zone's enabled tip amounts in the trip currency (RiderAppConfig.tips), else the country default. */
export async function tipAmountsFor(ex: Executor, zoneId: string, currency: string): Promise<number[]> {
  const doc = await liveDocument<{ tips?: Array<{ amount?: Money; enabled?: boolean }> }>(ex, "rider_app_config", zoneId);
  const tips = doc?.document.tips;
  // Deep fix 2026-11-02 (live sweep H-4, Paris tip not saved): a zone document whose tips are all in another currency
  // (a Swedish copy) is not the zone's tips; the country's own amounts apply then.
  if (Array.isArray(tips) && tips.some((t) => t.amount?.currency === currency)) return tips.filter((t) => t.enabled !== false && t.amount?.currency === currency).map((t) => Number(t.amount!.amountMinor));
  const zone = await ex.selectFrom("zones").select("country").where("zone_id", "=", zoneId).executeTakeFirst();
  return (C.configDefaults.countries[zone?.country ?? ""]?.tips ?? []).filter((t) => t.currency === currency).map((t) => t.amountMinor);
}

export type TipRules = { cashAfterTrip: boolean; cashInCarMinutes: number; customAmount: boolean; customMax: Money };
/** RiderAppConfig.tipRules with the defaults (cash only in the car within 5 min, presets only, max SE 200 kr / FR 20 €). */
export function tipRulesOf(doc: unknown, country: string, currency: string, presets: readonly number[] = []): TipRules {
  const d = C.configDefaults.tipRules;
  const r = (doc as { tipRules?: Record<string, unknown> } | null | undefined)?.tipRules ?? {};
  const max = r["customMax"] as Money | undefined;
  const fallback = d.customMax[country];
  return {
    cashAfterTrip: typeof r["cashAfterTrip"] === "boolean" ? r["cashAfterTrip"] : d.cashAfterTrip,
    cashInCarMinutes: typeof r["cashInCarMinutes"] === "number" && Number.isInteger(r["cashInCarMinutes"]) && r["cashInCarMinutes"] >= 0 && r["cashInCarMinutes"] <= 60 ? r["cashInCarMinutes"] : d.cashInCarMinutes,
    customAmount: typeof r["customAmount"] === "boolean" ? r["customAmount"] : d.customAmount,
    // Checker (3): never unlimited — the document's, else the country default, else 20 × the highest preset (at least 1).
    customMax: max && max.currency === currency && Number.isInteger(max.amountMinor) && max.amountMinor > 0 ? max : fallback && fallback.currency === currency ? fallback : { amountMinor: Math.max(1, 20 * Math.max(0, ...presets)), currency },
  };
}

const TIP_STATUSES = (trip: TripRow) => trip.status === "completed" || (trip.status === "cancelled_by_rider" && trip.ended_by_command === "end_early");

/**
 * POST /trips/{tripId}/tip, RatingRequest.tip (contract.json#finish.tips): once per trip after the end; one of the zone's
 * amounts; 100 % to the driver (an earnings entry kind tip; a cash tip is cash he already holds).
 */
export async function giveTip(trx: Trx, riderId: string, tripId: string, body: unknown, supported: readonly string[], now: Date) {
  // Another rider's trip is 404 before the body is looked at.
  const trip = await lockOwnTrip(trx, tripId, { actor: "rider", subjectId: riderId });
  const problem = schemaProblem("TipRequest", body);
  if (problem !== null) throw badRequest(`The tip is not valid: ${problem}.`, "invalid_body");
  const tip = body as { amount: Money; method: string };
  if (!TIP_STATUSES(trip) || trip.driver_id === null) {
    throw new ApiError("invalid_transition", "A tip is only possible after a finished trip.", { reason: "tip_not_allowed", projection: tripProjection(trip, "rider") });
  }
  if (trip.tip) throw new ApiError("conflict", "You already tipped for this trip.", { reason: "tip_already_given", projection: tripProjection(trip, "rider") });
  if (tip.amount.currency !== trip.currency) throw badRequest(`The tip is in ${trip.currency}.`, "currency_mismatch");
  const amounts = await tipAmountsFor(trx, trip.zone_id, trip.currency);
  if (amounts.length === 0) throw badRequest("Tips are not on here.", "tips_not_available");
  const zone = await trx.selectFrom("zones").select("country").where("zone_id", "=", trip.zone_id).executeTakeFirst();
  const rules = tipRulesOf((await liveDocument(trx, "rider_app_config", trip.zone_id))?.document, zone?.country ?? "", trip.currency, amounts);
  if (!amounts.includes(tip.amount.amountMinor)) {
    // Builder question 2 (admin tipRules.customAmount): any whole amount from 1 up to customMax, when on.
    if (!rules.customAmount || tip.amount.amountMinor < 1) throw badRequest(TIP_TEXT.choose(amounts, trip.currency), "tip_amount_not_allowed");
    if (tip.amount.amountMinor > rules.customMax.amountMinor) throw badRequest(TIP_TEXT.atMost(rules.customMax.amountMinor, trip.currency), "tip_above_max");
  }
  // Builder question 1 (admin tipRules.cashAfterTrip, default off): a cash tip only while the rider is in the car.
  if (tip.method === "cash" && !rules.cashAfterTrip && trip.ended_at && now.getTime() > trip.ended_at.getTime() + rules.cashInCarMinutes * 60_000) {
    throw new ApiError("conflict", "A cash tip can only be given in the car.", { reason: "tip_cash_after_trip_off", projection: tripProjection(trip, "rider") });
  }
  // v0.18.223 (Fable design: no tips by card): a tip is never charged to a card; card / Apple Pay tips are coming soon.
  await checkPaymentMethod(trx, trip.zone_id, tip.method, supported.filter((m) => !isCardMethod(m)));
  const value = { amount: { amountMinor: tip.amount.amountMinor, currency: trip.currency }, method: tip.method, driverShare: { amountMinor: tip.amount.amountMinor, currency: trip.currency }, at: now.toISOString() };
  await trx.updateTable("trips").set({ tip: JSON.stringify(value) }).where("trip_id", "=", tripId).execute();
  await credit(trx, { driverId: trip.driver_id, tripId, kind: "tip", currency: trip.currency, amount: tip.amount.amountMinor, cash: tip.method === "cash" ? tip.amount.amountMinor : 0 }, now);
  // No version change (the trip ended): a payment_updated event, so both apps see the tip at once.
  const updated = await trx.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  await appendTripEvent(trx, { tripId, kind: "payment_updated", version: updated.version, occurredAt: now, projection: tripProjection(updated, "admin", { forEvent: true, sequence: Number(updated.sequence) + 1 }) });
  return value;
}

/* ---------------------------------------------------------------- receipts */

const PAID = new Set(["captured", "partially_refunded", "refunded"]);
const FEE_LINES = new Set(["cancel_fee"]);

export type ReceiptViewer = "rider" | "driver" | "admin";

/** Receipt (contract.json#finish.receipt) of an ended trip, from the trips row and its refunds. */
export async function receiptOf(ex: Executor, trip: TripRow, viewer: ReceiptViewer) {
  const lines = ((trip.fare_lines as Array<{ code: string; amount: Money }>) ?? []).filter((l) => !["pickup_pay", "driver_bonus"].includes(l.code));
  const feeTrip = lines.some((l) => FEE_LINES.has(l.code));
  if (trip.ended_at === null || (!PAID.has(trip.payment_status ?? "") && !feeTrip)) {
    throw new ApiError("invalid_transition", "There is no receipt for this trip yet.", { reason: "receipt_not_ready" });
  }
  const zone = await ex.selectFrom("zones").select("country").where("zone_id", "=", trip.zone_id).executeTakeFirst();
  const refunds = await ex.selectFrom("refunds").select(["refund_id", "amount_minor", "created_at"]).where("trip_id", "=", trip.trip_id).where("status", "=", "done").orderBy("created_at").execute();
  const m = (amountMinor: number): Money => ({ amountMinor, currency: trip.currency });
  const wallet = Number(trip.wallet_applied_minor ?? 0);
  const fare = Number(trip.fare_minor);
  // BQ-M25: cash only on a pay-in-car trip (a card / in-app trip shows 0 cash paid, even on a row written before).
  const cash = trip.payment_method !== "cash" ? 0 : trip.cash_collected_minor === null ? Math.max(0, fare - wallet) : Number(trip.cash_collected_minor);
  // J8 (supervisor SF1; finish.receipt / moneyBase.commission "Receipt.debtIncluded show it as its own line"): the debt
  // is paid on every paid end with the rider on board, so the line shows on all of them (the same rule as the refund).
  const debt = debtPaidEnd(trip) ? debtOf(trip.fare_lines) : 0;
  const tip = trip.tip as { amount: Money; method: string } | null;
  const end = endInfoOf(trip);
  const refunded = refunds.reduce((sum, r) => sum + Number(r.amount_minor), 0);
  return {
    tripId: trip.trip_id,
    issuedAt: trip.ended_at.toISOString(),
    zoneId: trip.zone_id,
    country: zone?.country ?? "SE",
    currency: trip.currency,
    categoryId: trip.category_id,
    // Step 2E (owner: no exact addresses in the driver's trip history): the driver's receipt of an ended trip shows
    // its places masked (src/trips/ride/driverPlaceMask.ts); the rider and the admin see them exact.
    ...(viewer === "driver" && ENDED.has(trip.status)
      ? maskTripPlaces({ pickup: trip.pickup, dropoff: trip.dropoff, stops: trip.stops ?? [] })
      : { pickup: trip.pickup, dropoff: trip.dropoff, stops: trip.stops ?? [] }),
    paymentMethod: trip.payment_method,
    fareLines: lines,
    total: m(fare),
    // The driver's copy leaves out what the rider's wallet paid (contract §2: the rider's money is not the driver's).
    ...(viewer === "driver" ? {} : { walletPaid: m(wallet) }),
    // contract 0.18.247 (cardOnReceipt.ts): what the card has to pay, paid and still owes; never on the driver's copy.
    ...(viewer === "driver" ? {} : await cardReceiptFields(ex, trip)),
    cashPaid: m(cash),
    ...(debt > 0 ? { debtIncluded: m(debt) } : {}),
    ...(tip ? { tip: { amount: tip.amount, method: tip.method } } : {}),
    refunds: refunds.map((r) => ({ refundId: r.refund_id, amount: m(Number(r.amount_minor)), at: r.created_at.toISOString() })),
    refunded: m(refunded),
    endedEarly: end.endedEarly,
    ...(end.endedBy ? { endedBy: end.endedBy } : {}),
    ...(end.reasonCode ? { endedEarlyReason: end.reasonCode } : {}),
    ...(trip.distance_meters !== null ? { distanceMeters: trip.distance_meters } : {}),
    // v0.18.205 (contract.json#guestBooking.receipt): the guest booked for, beside the account holder.
    ...(trip.guest_name ? { guestName: trip.guest_name } : {}),
    // v0.18.209 (contract.json#moveraCredit.receiptNumber): the running number of the country and year (absent before 0170).
    ...(trip.receipt_number ? { receiptNumber: trip.receipt_number } : {}),
    // v0.18.226 P1b (contract.json#finish.receipt.fields226): the simple receipt's ride facts, all optional.
    ...(await receiptFacts(ex, trip, viewer)),
    // v0.18.226 (owner 2026-12-16): the lost-items row and the invoice download, rider view only.
    ...(viewer === "rider" ? await invoiceFacts(ex, trip) : {}),
    // v0.18.226 P1b 2D (contract.json#finish.receipt.fields226.myRating): the rider's own stars, rider view only
    // (shown to him even when an admin or a word rule hid the rating).
    ...(viewer === "rider" ? await myRatingOf(ex, trip.trip_id) : {}),
  };
}

async function myRatingOf(ex: Executor, tripId: string): Promise<{ myRating?: { stars: number } }> {
  const row = await ex.selectFrom("ratings").select("stars").where("trip_id", "=", tripId).where("rater", "=", "rider").executeTakeFirst();
  return row ? { myRating: { stars: Number(row.stars) } } : {};
}

const ENDED: ReadonlySet<string> = new Set(DRIVER_HISTORY_STATUSES);
const MIN_RATINGS_SHOWN = 5;
/** finish.receipt.fields226: times, category name, car, driver first name + public rating, card brand / last 4. */
async function receiptFacts(ex: Executor, trip: TripRow, viewer: ReceiptViewer) {
  const started = trip.boarded_at ?? trip.started_at;
  const summary = (trip.driver_summary ?? null) as { firstName?: string; vehicle?: { plate?: string; make?: string; model?: string } } | null;
  const category = await ex.selectFrom("categories").select("label").where("category_id", "=", trip.category_id).executeTakeFirst();
  const driver = trip.driver_id ? await ex.selectFrom("drivers").select(["first_name", "rating_sum", "rating_count"]).where("driver_id", "=", trip.driver_id).executeTakeFirst() : undefined;
  const count = Number(driver?.rating_count ?? 0);
  const firstName = summary?.firstName ?? driver?.first_name;
  // P1 step 8(b) B2 (tripCardShown): the card stored at hold time, else the old fallback. v0.18.230 B4
  // (finish.receipt.fields226 payment): also the card behind Apple Pay / Google Pay when stored at hold time, never to the driver.
  const shown = await tripCardShown(ex, trip);
  const card = shown && (!shown.wallet || viewer !== "driver") ? shown : undefined;
  const v = summary?.vehicle;
  return {
    ...(started ? { startedAt: started.toISOString() } : {}),
    ...(trip.ended_at ? { endedAt: trip.ended_at.toISOString() } : {}),
    ...(started && trip.ended_at ? { durationSeconds: Math.max(0, Math.round((trip.ended_at.getTime() - started.getTime()) / 1000)) } : {}),
    ...(category?.label ? { categoryLabel: category.label } : {}),
    ...(v?.plate ? { vehicle: { plate: v.plate, ...(v.make ? { make: v.make } : {}), ...(v.model ? { model: v.model } : {}) } } : {}),
    ...(firstName ? { driver: { firstName, ...(count >= MIN_RATINGS_SHOWN ? { rating: Math.round((Number(driver!.rating_sum) / count) * 10) / 10 } : {}) } } : {}),
    ...(card ? { payment: { brand: card.brand, last4: card.last4 } } : {}),
  };
}

export async function riderReceipt(ex: Executor, riderId: string, tripId: string) {
  return receiptOf(ex, await readOwnTrip(ex, tripId, { actor: "rider", subjectId: riderId }), "rider");
}
export async function driverReceipt(ex: Executor, driverId: string, tripId: string) {
  return receiptOf(ex, await readOwnTrip(ex, tripId, { actor: "driver", subjectId: driverId }), "driver");
}

async function adminTripRow(ex: Executor, who: Principal, tripId: string): Promise<TripRow> {
  const trip = await ex.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirst();
  if (!trip) throw new ApiError("not_found", "No such trip.", { reason: "trip_not_found" });
  if (!adminCoversZone(who, trip.zone_id)) throw new ApiError("forbidden", "This trip is outside your zones.", { reason: "zone_out_of_scope" });
  return trip;
}

export async function adminReceipt(ex: Executor, who: Principal, tripId: string) {
  return receiptOf(ex, await adminTripRow(ex, who, tripId), "admin");
}

/** English error texts of the tip and driver-pay checks (exported for tests). */
export const TIP_TEXT = {
  choose: (amounts: number[], currency: string) => `Choose one of the amounts: ${amounts.map((a) => moneyText({ amountMinor: a, currency: currency as CurrencyCode })).join(", ")}.`,
  atMost: (max: number, currency: string) => `At most ${moneyText({ amountMinor: max, currency: currency as CurrencyCode })}.`,
};
export const PAY_TEXT = {
  atMost: (max: number, currency: string) => `One change is at most ${moneyText({ amountMinor: max, currency: currency as CurrencyCode })}.`,
  belowZero: (before: number, currency: string) => `The driver's pay on this trip is ${moneyText({ amountMinor: before, currency: currency as CurrencyCode })}; it cannot go below 0.`,
};
const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (all, key: string) => values[key] ?? all);
// contract.json#moneyDisplay (owner 2026-11-14): the currency's own format in every language, whole amounts with decimals.
export const amountText = (m: Money, _lang: string) => moneyText(m);
/** v0.18.66 §87: the one notice-language rule (the person's language, else the trip country's, TN fr, else en; was sv). */
const languageOf = (ex: Executor, table: "riders" | "drivers", id: string, zoneId: string): Promise<Lang> =>
  noticeLanguage(ex, { actor: table === "riders" ? "rider" : "driver", id }, zoneId);

/** POST /admin/trips/{tripId}/receipt/resend { reason }: a bell + push kind receipt to the rider, audited. */
export async function resendReceipt(trx: Trx, who: Principal, tripId: string, body: { reason: string }, now: Date) {
  const trip = await adminTripRow(trx, who, tripId);
  const receipt = await receiptOf(trx, trip, "admin");
  const lang = await languageOf(trx, "riders", trip.rider_id, trip.zone_id);
  const date = trip.ended_at!.toISOString().slice(0, 10);
  const { texts, ...text } = noticeTexts(lang, (l) => ({ title: TEXTS_RECEIPT["resendTitle"]![l]!, body: fill(TEXTS_RECEIPT["resendBody"]![l]!, { date, amount: amountText(receipt.total, l) }) }));
  const notificationId = await notify(trx, {
    audience: "rider",
    subjectId: trip.rider_id,
    kind: "receipt",
    ...text,
    deepLink: `movera-rider://trips/${tripId}/receipt`, // v0.18.49 §71 (owner Q9): trips/{id}
    tripId,
    data: { tripId, texts },
  }, now);
  await audit(trx, { adminId: who.subjectId, action: "trip.receipt_resend", targetType: "trip", targetId: tripId, zoneId: trip.zone_id, detail: { reason: body.reason, notificationId }, at: now });
  return { tripId, notificationId, sentAt: now.toISOString() };
}

/* ---------------------------------------------------------------- the admin changes the driver's pay */

/** CountryRules.driverPayChangeMax of the zone (its own, else its country's Standard), else the country default. */
export async function payChangeMaxOf(ex: Executor, zoneId: string, currency: string): Promise<number> {
  const rules = await liveDocument<{ driverPayChangeMax?: Money }>(ex, "country_rules", zoneId);
  const own = rules?.document.driverPayChangeMax;
  if (own && own.currency === currency && Number.isInteger(own.amountMinor) && own.amountMinor > 0) return own.amountMinor;
  const zone = await ex.selectFrom("zones").select("country").where("zone_id", "=", zoneId).executeTakeFirst();
  const fallback = C.configDefaults.driverPayChangeMax[zone?.country ?? ""];
  return fallback && fallback.currency === currency ? fallback.amountMinor : 100_000;
}

/**
 * POST /admin/trips/{tripId}/driver-pay { expectedVersion, change, reason } (contract.json#finish.driverMoney.payChange): an earnings
 * adjustment on an ended trip, paid with the next payout; the driver's total never below 0; audited; a bell to the driver.
 */
export async function adminDriverPay(trx: Trx, who: Principal, tripId: string, body: { expectedVersion: number; change: Money; reason: string }, now: Date): Promise<TripRow> {
  const trip = await lockTrip(trx, tripId);
  if (!adminCoversZone(who, trip.zone_id)) throw new ApiError("forbidden", "This trip is outside your zones.", { reason: "zone_out_of_scope" });
  // v0.18.82 S5 J4 (moneyBase.versionGuard, owner 106): on the locked trip; a pay change raises the trip version, so a
  // second click with the same version gets 409 with the fresh admin TripProjection and no second adjustment.
  expectVersion(trip, body.expectedVersion, "admin");
  if (trip.driver_id === null) throw new ApiError("invalid_transition", "This trip has no driver.", { reason: "driver_pay_no_driver", projection: tripProjection(trip, "admin") });
  if (trip.ended_at === null) throw new ApiError("invalid_transition", "Change the pay after the trip ended.", { reason: "driver_pay_not_ended", projection: tripProjection(trip, "admin") });
  if (body.change.currency !== trip.currency) throw badRequest(`The pay is in ${trip.currency}.`, "currency_mismatch");
  if (body.change.amountMinor === 0) throw badRequest("The change cannot be 0.", "invalid_amount");
  // Checker (2): one change is at most the country's (or zone's) driverPayChangeMax (Admin › Tips & limits).
  const max = await payChangeMaxOf(trx, trip.zone_id, trip.currency);
  if (Math.abs(body.change.amountMinor) > max) throw badRequest(PAY_TEXT.atMost(max, trip.currency), "driver_pay_above_max");
  const before = driverTotalOf(trip);
  const after = before + body.change.amountMinor;
  if (after < 0) throw badRequest(PAY_TEXT.belowZero(before, trip.currency), "driver_pay_below_zero");
  await credit(trx, { driverId: trip.driver_id, tripId, kind: "adjustment", currency: trip.currency, amount: body.change.amountMinor }, now);
  const updated = await touchTrip(trx, trip, { driver_adjustments_minor: Number(trip.driver_adjustments_minor ?? 0) + body.change.amountMinor }, now);
  // v0.18.82 S5 J5 (moneyBase.kpiMoney): a pay change is Movera's money on the TRIP's day; an older, already stored day
  // is re-summed now (like a refund), so Reports › Money never waits for a re-sum.
  await resumTripDay(trx, tripId, now);
  await audit(trx, { adminId: who.subjectId, action: "trip.driver_pay", targetType: "trip", targetId: tripId, zoneId: trip.zone_id, detail: { reason: body.reason, change: body.change, before: { amountMinor: before, currency: trip.currency }, after: { amountMinor: after, currency: trip.currency } }, at: now });
  const lang = await languageOf(trx, "drivers", trip.driver_id, trip.zone_id);
  const sign = body.change.amountMinor > 0 ? "+" : "−";
  const { texts, ...text } = noticeTexts(lang, (l) => ({
    title: TEXTS_MONEY["yourShare"]![l]!,
    body: fill(TEXTS_MONEY["payChanged"]![l]!, { change: sign + amountText({ amountMinor: Math.abs(body.change.amountMinor), currency: trip.currency }, l), reason: body.reason }),
  }));
  await notify(trx, {
    audience: "driver",
    subjectId: trip.driver_id,
    kind: "driver_pay_changed",
    ...text,
    deepLink: `movera-driver://trips/${tripId}`, // v0.18.49 §71 (owner Q9): trips/{id}
    tripId,
    data: { tripId, texts },
  }, now);
  return updated;
}
