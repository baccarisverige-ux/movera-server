import { archivedTypes } from "../pricing/archivedTypes.js";
import { sql } from "kysely";
import { holdAmountOf } from "../payments/cardZone.js";
import { shownHoldPercentOf } from "../payments/rideCard.js";
import { riderDebt, DEBT_MODEL_SINCE } from "../riders/debt.js";
import { contractAtLeast } from "../drivers/reminders.js";
import { checkTripLength, checkWindow } from "../reservations/service.js";
import { checkMaxStops, maxStopsOf } from "../trips/onTripSettings.js";
import { contract } from "../contract/contract.js";
import type { Db, Executor, Trx } from "../db/db.js";
import { pickupEtaSecondsFor } from "../trips/upgrade.js";
import { tripTimeRouter } from "../maps/liveTraffic.js";
import { schemaProblem } from "../contract/schemas.js";
import { plainStops, resolveAirportPlaces } from "../airports/service.js";
import { ApiError, badRequest } from "../http/errors.js";
import { newId } from "../ids.js";
import { liveDocument } from "../config/service.js";
import { zoneAt } from "../config/zoneLookup.js";
import { legKey, type LatLng, type RouteLeg, type Router } from "../maps/routing.js";
import { FareError, priceFare, type FareLine, type PricingDocument } from "../rules/fare.js";
import { asksSeatOutsideChildSeat, type PriceExtras } from "../rules/priceExtras.js";
import { fixedRouteExtras } from "../rules/fixedRoutePlaces.js";
import { airportExtras } from "../pricing/airport.js";
import { surgeFor, type DocSurge } from "../pricing/surge.js";
import { haversineKm } from "../maps/routing.js";
import { checkMinTrip, minTripMetersOf } from "./minTrip.js";
import { quoteDiscounter, type QuoteDiscountView } from "../promotions/wire.js";
import { discountViewOf, quotePickupLockMeters, lockConditions, lockResult, lockRootOf, riderPays, rowRiderPays, type LockCheck, type LockRoot, type PriceLock } from "./pickupLock.js";
import { quoteCardDebt } from "../payments/cardDebtWallet.js";

/**
 * POST /quotes (contract §3.5, §7): a price per category for one route, from the pickup zone's published pricing
 * document and the server's own route. Each quote is stored with what it was priced from, so the trip and the
 * final fare use the same numbers, and is valid for QUOTE_TTL_SECONDS.
 */

export const QUOTE_TTL_SECONDS = 300;

const SEED: readonly string[] = (contract as unknown as { categories: { seed: string[] } }).categories.seed;
/** The contract's category order (categories.seed), then any other category by id; jsonb does not keep key order. */
export function byCatalogOrder(a: string, b: string): number {
  const ia = SEED.indexOf(a);
  const ib = SEED.indexOf(b);
  if (ia !== -1 || ib !== -1) return (ia === -1 ? Infinity : ia) - (ib === -1 ? Infinity : ib);
  return a < b ? -1 : a > b ? 1 : 0;
}

type Place = { address?: string; lat: number; lng: number };
export type QuoteRequest = { pickup: Place; dropoff: Place; stops: Place[]; categoryIds?: string[]; kind?: "live" | "scheduled"; scheduledAt?: string; paymentMethod?: string; lockFromQuoteId?: string } & PriceExtras;

export type QuoteView = {
  quoteId: string;
  categoryId: string;
  total: { amountMinor: number; currency: string };
  /** Fable research M1: the amount a card booking holds (zones with card on only). */
  cardHold?: { amount: { amountMinor: number; currency: string } };
  fareLines: FareLine[];
  expiresAt: string;
  pickup: Place;
  dropoff: Place;
  stops: Place[];
  surgeMultiplier: number;
  surge?: { multiplier: number; until?: string };
  /** v0.18.30 (contract.json#smallFixes.quotePickupTime, owner Q8): the booked pickup time; null on a live quote. */
  pickupAt: string | null;
  /** v0.18.163 (contract.json#liveTraffic.quote). */
  tripSeconds: number;
  tripMeters: number;
  /** route-eta-2026-12-01: seconds for the nearest available driver of the category to reach the pickup; null: none online or a booked ride. */
  pickupEtaSeconds: number | null;
  /** v0.18.200 (contract.json#busyCategory): busy = no free online driver of the category now; a booked ride is never busy. */
  availability: "available" | "busy";
  routeSource: "google" | "osrm" | "estimate";
  /** v0.18.167 (contract.json#googleRouteLine): the stored Google polyline, only when routeSource is google. */
  routePolyline?: string;
  /** S5 J8 (contract v0.18.84 debtModel.quoteInfo): the rider's debt in the quote's currency, information only. */
  walletDebt?: { amountMinor: number; currency: string };
  cardDebt?: { amountMinor: number; currency: string };
  /** v0.18.213 (contract.json#promotions.quote): Movera's discount on this price; `total` stays the full price. Absent = none. */
  appliedDiscount?: QuoteDiscountView;
  /** v0.18.222 (contract.json#pickupLock): present only on a category where the lock conditions a-d held. */
  priceLock?: PriceLock;
  /** v0.18.222 amended 2026-12-14 (contract.json#pickupLock.circle.quoteField): this quote's circle; absent = 0 = off. */
  pickupLockMeters?: number;
};

export type QuoteWarning = { reason: "same_pickup_dropoff"; meters: number; limitMeters: number };
export type QuoteList = { quotes: QuoteView[]; zoneId: string; serverTime: string; warnings?: QuoteWarning[] };

/** contract.json#configDefaults.samePointWarnMeters: the owner's Q9 default. */
export const SAME_POINT_WARN_DEFAULT = 100;

/**
 * v0.18.30 (contract.json#smallFixes.samePoint, owner Q9 "Warn him but can accept booking"): the zone's
 * booking.samePointWarnMeters (driver document, admin Dispatch › Rides "Shortest ride (m)"), 0-1000, 0 = never warn.
 */
async function samePointWarnMeters(trx: Trx, zoneId: string): Promise<number> {
  const doc = await liveDocument<{ booking?: { samePointWarnMeters?: unknown } }>(trx, "driver_app_config", zoneId);
  const value = doc?.document.booking?.samePointWarnMeters;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1000 ? value : SAME_POINT_WARN_DEFAULT;
}

/** A warning (never an error) when pickup and drop-off are this close and there are no stops. */
export async function samePointWarning(trx: Trx, zoneId: string, body: Pick<QuoteRequest, "pickup" | "dropoff" | "stops">): Promise<QuoteWarning | null> {
  if (body.stops.length > 0) return null;
  const limitMeters = await samePointWarnMeters(trx, zoneId);
  if (limitMeters === 0) return null;
  const meters = Math.round(haversineKm(body.pickup, body.dropoff) * 1000);
  return meters <= limitMeters ? { reason: "same_pickup_dropoff", meters, limitMeters } : null;
}

/**
 * Fix plan rerun 2026-11-05 (proof job Q1): the road route is asked BEFORE the idempotency transaction, so a quote
 * never holds a pooled database connection while it waits up to 2.5 s for the route service (as trips/eta.ts does).
 * Only a valid request is routed (an invalid one is refused inside, as before, with no route call). The returned
 * router hands createQuotes that same leg for the same points (or the same error at the same step), so the answer,
 * the stored quote and the idempotency behaviour are unchanged; any other points still go to the real router.
 */
export async function routeBeforeTransaction(roads: Router, request: unknown, ex: Executor, traffic?: Router): Promise<Router> {
  let router = roads;
  if (schemaProblem("QuoteRequest", request) !== null) return router;
  const body = request as QuoteRequest;
  // Q120 follow-up SF-1 (Rules REMINDERS 137): what createQuotes refuses on the zone before it routes (no open zone at
  // the pickup, more stops than the zone allows) is not routed either; createQuotes reads both again and gives the
  // same answer as before. Without this a request with 2,000 stops was routed with all its points before its
  // 400 too_many_stops (the schema has no upper limit on stops). Plain reads, no transaction.
  const zone = await zoneAt(ex, body.pickup);
  if (zone === null || !zone.open || body.stops.length > (await maxStopsOf(ex, zone.zoneId))) return router;
  // v0.18.163 (contract.json#liveTraffic.setting): live traffic when the zone's dispatch setting is on (default SE, FR).
  router = await tripTimeRouter(ex, zone.zoneId, { roads, ...(traffic ? { traffic } : {}) });
  const wanted = legKey(quotePoints(body));
  // v0.18.171 (contract.json#googleRoadLines.dailyBudget): a Google call here counts on the quotes' share, by country.
  const country = router === traffic ? (await ex.selectFrom("zones").select("country").where("zone_id", "=", zone.zoneId).executeTakeFirst())?.country : undefined;
  const result: { leg: RouteLeg } | { error: unknown } = await router.route(quotePoints(body), { budget: { kind: "quote", ...(country ? { country } : {}) } }).then(
    (leg) => ({ leg }),
    (error: unknown) => ({ error }),
  );
  return {
    async route(points: LatLng[]): Promise<RouteLeg> {
      if (legKey(points) !== wanted) return router.route(points);
      if ("error" in result) throw result.error;
      return result.leg;
    },
  };
}

function quotePoints(body: QuoteRequest): LatLng[] {
  return [body.pickup, ...body.stops, body.dropoff].map((p) => ({ lat: p.lat, lng: p.lng }));
}

export async function createQuotes(trx: Trx, deps: { router: Router }, riderId: string, request: unknown, now: Date, options: { contractVersion?: unknown } = {}): Promise<QuoteList> {
  const problem = schemaProblem("QuoteRequest", request);
  if (problem !== null) throw badRequest(`The quote request is not valid: ${problem}.`, "invalid_body");
  const body = request as QuoteRequest;
  // v0.18.224 (contract.json#airportPickup.validation): an airport point must be real and within 30 m; the server labels it.
  [body.pickup, body.dropoff] = (await resolveAirportPlaces(trx, [body.pickup, body.dropoff])) as [typeof body.pickup, typeof body.dropoff];
  body.stops = plainStops(body.stops);
  const kind = body.kind ?? "live";
  if (kind === "scheduled" && body.scheduledAt === undefined) throw badRequest("A scheduled ride needs scheduledAt.", "scheduled_at_missing");

  const zone = await zoneAt(trx, body.pickup);
  // Rides start only in the open zones (owner decision 15); anywhere else is "not available here yet".
  if (zone === null || !zone.open) throw new ApiError("forbidden", "Movera is not available here yet.", { reason: "service_not_available" });
  // v0.18.9 (contract.json#onTrip.maxStops, owner G7 decision 5): the zone's max stops, checked by the server.
  await checkMaxStops(trx, zone.zoneId, body.stops.length);
  // v0.18.17 (contract.json#bookLater.window, owner Q1): 15 min to 90 days ahead by default, the zone's admin setting.
  if (kind === "scheduled") await checkWindow(trx, zone.zoneId, new Date(body.scheduledAt!), now);
  const pricing = await liveDocument<PricingDocument>(trx, "pricing", zone.zoneId);
  if (pricing === null) throw new ApiError("unavailable", "Prices are not set for this area yet.", { reason: "pricing_not_published", retryAfterSeconds: 60 });
  // v0.18.44 §67 (contract.json#sameAddress): a drop-off closer than the zone's minTripMeters is refused before routing.
  checkMinTrip(minTripMetersOf(pricing.document), body);

  const leg = await deps.router.route(quotePoints(body));
  const km = leg.distanceMeters / 1000;
  // v0.18.17 (contract.json#bookLater.window): the zone's longest booked ride (demo admin: 60 km).
  if (kind === "scheduled") await checkTripLength(trx, zone.zoneId, km);
  const minutes = leg.durationSeconds / 60;

  // S5 J8 (contract v0.18.84 debtModel.readAtPayment, owner Q-M2 "read at payment"): the rider's debt is never copied
  // into a price any more; it is read when the trip is paid. Quote.walletDebt (debtModel.quoteInfo, owner Q-S5-5) shows it
  // under the price, information only, in THIS zone's currency (v0.18.7 Q3: never another currency's debt).
  const debtHere = await riderDebt(trx, riderId, pricing.document.currency);
  const walletDebt = debtHere > 0 && contractAtLeast(options.contractVersion, DEBT_MODEL_SINCE) ? { walletDebt: { amountMinor: debtHere, currency: pricing.document.currency } } : {};
  const cardDebt = await quoteCardDebt(trx, riderId, pricing.document.currency, options.contractVersion); // v0.18.228 debtWallet.nextRide

  // v0.7.1 (§3.5, §16): the rider's fixed route; the airport fees from the airport zones (the server decides).
  // Fable money check 2026-12-29 fault 12 (contract.json#pricing.fixedRoutePlaces): the fixed route is the server's choice
  // from the two places (per category, below); a fixedRouteId the rider sends is not read.
  const extras: PriceExtras = { ...(await airportExtras(trx, body.pickup, body.dropoff)) };
  const extrasOf = (categoryId: string): PriceExtras => ({ ...extras, ...fixedRouteExtras(pricing.document, categoryId, body.pickup, body.dropoff) });
  const docSurge = (pricing.document as unknown as { surge?: DocSurge }).surge;

  const wanted = body.categoryIds ?? Object.keys(pricing.document.categories).sort(byCatalogOrder);
  const quotes: QuoteView[] = [];
  const expiresAt = new Date(now.getTime() + QUOTE_TTL_SECONDS * 1000);
  // v0.18.213 (contract.json#promotions.quote): null while the country's promotions switch is off (default) or the rider
  // has no promotion: then nothing below changes and the quotes are exactly today's.
  // v0.18.222 (contract.json#pickupLock): one id for the quotes of this answer (its batch), so a later pin move can
  // name any of them and find the whole root answer.
  const batchId = newId("qbt", now.getTime());
  // 2026-12-14 (contract.json#pickupLock.circle): every quote of the answer carries the radius of its circle.
  const lockMeters = await quotePickupLockMeters(trx, zone.zoneId, pricing.scope ?? zone.zoneId, pricing.document);
  const discounter = await quoteDiscounter(trx, { riderId, zoneId: zone.zoneId, currency: pricing.document.currency, paymentMethod: body.paymentMethod, pickupAt: kind === "scheduled" ? new Date(body.scheduledAt!) : null, now, contractVersion: options.contractVersion });
  const archived = await archivedTypes(trx);
  for (const categoryId of wanted) {
    const category = pricing.document.categories[categoryId];
    if (category === undefined || !category.enabled || archived.has(categoryId)) {
      if (body.categoryIds !== undefined) throw badRequest(`${categoryId} is not offered here.`, "category_not_offered");
      continue;
    }
    // v0.7.1: one seat fee, only on Child Seat; a seat asked for on another car type is refused.
    if (asksSeatOutsideChildSeat(body as unknown as Record<string, unknown>, categoryId)) throw badRequest(`${categoryId} has no child seat; book Child Seat.`, "seat_not_offered");
    // The surge in force now: the manual surge, else the highest planned window, else smart surge.
    const surge = await surgeFor(trx, zone.zoneId, docSurge, categoryId, now);
    let fare;
    try {
      // Stops are quoted with no waiting; the fare at the end adds what really happened.
      fare = priceFare(pricing.document, { categoryId, km, minutes, kind, stopWaitSeconds: body.stops.map(() => 0), surgeMultiplier: surge.multiplier, ...extrasOf(categoryId) });
    } catch (error) {
      if (error instanceof FareError) throw new ApiError("unavailable", "Prices for this area are not usable right now.", { reason: "pricing_invalid" });
      throw error;
    }
    const quoteId = newId("qte", now.getTime());
    await trx
      .insertInto("quotes")
      .values({
        quote_id: quoteId,
        rider_id: riderId,
        zone_id: zone.zoneId,
        category_id: categoryId,
        kind,
        scheduled_at: body.scheduledAt ?? null,
        pickup: JSON.stringify(body.pickup),
        dropoff: JSON.stringify(body.dropoff),
        stops: JSON.stringify(body.stops),
        distance_meters: leg.distanceMeters,
        duration_seconds: leg.durationSeconds,
        route_source: leg.source,
        route_polyline: leg.polyline ?? null,
        surge_multiplier: fare.surgeMultiplier,
        price_extras: JSON.stringify(extrasOf(categoryId)),
        currency: fare.total.currency,
        total_minor: fare.total.amountMinor,
        fare_lines: JSON.stringify(fare.fareLines),
        driver_earnings_minor: fare.driverEarnings.amountMinor,
        pricing_version: pricing.version,
        pricing_scope: pricing.scope,
        payment_method: body.paymentMethod ?? null,
        expires_at: expiresAt,
        used_at: null,
        batch_id: batchId,
        surge_until: fare.surgeMultiplier > 1 && surge.until ? surge.until : null,
        pickup_lock_meters: lockMeters,
        created_at: now,
      })
      .execute();
    // route-eta-2026-12-01: the pickup time from the nearest available driver of the category (null: none online).
    const appliedDiscount = discounter === null ? null : await discounter({ quoteId, categoryId, fareLines: fare.fareLines, distanceMeters: leg.distanceMeters, commissionMinor: fare.total.amountMinor - fare.driverEarnings.amountMinor });
    const pickupEtaSeconds = kind === "scheduled" ? null : await pickupEtaSecondsFor(trx, { pickup: body.pickup, zone_id: zone.zoneId }, categoryId, now);
    quotes.push({
      quoteId,
      categoryId,
      total: fare.total,
      fareLines: fare.fareLines,
      expiresAt: expiresAt.toISOString(),
      pickup: body.pickup,
      dropoff: body.dropoff,
      stops: body.stops,
      surgeMultiplier: fare.surgeMultiplier,
      pickupAt: kind === "scheduled" ? new Date(body.scheduledAt!).toISOString() : null,
      // v0.18.163 (contract.json#liveTraffic.quote): the drive time and distance this price used, and where they came from.
      tripSeconds: leg.durationSeconds,
      tripMeters: leg.distanceMeters,
      pickupEtaSeconds,
      // v0.18.200 (contract.json#busyCategory, owner "Busy but still can book"): from the same driver query; booked = never busy.
      availability: kind === "scheduled" || pickupEtaSeconds !== null ? "available" : "busy",
      routeSource: leg.source,
      // v0.18.167 (contract.json#googleRouteLine, owner 2026-11-26 "Oui, corriger"): the Google route this price used, so
      // the rider map draws it; the polyline the one quote call already stored, never a new call. Only when from Google.
      ...(leg.source === "google" && leg.polyline ? { routePolyline: leg.polyline } : {}),
      ...(fare.surgeMultiplier > 1 ? { surge: { multiplier: fare.surgeMultiplier, ...(surge.until ? { until: surge.until } : {}) } } : {}),
      ...walletDebt,
      ...cardDebt,
      ...(appliedDiscount ? { appliedDiscount } : {}),
      // Only when on: with the radius 0 the answer is exactly today's (test/e2e/43_pickup_lock_meters0).
      ...(lockMeters > 0 ? { pickupLockMeters: lockMeters } : {}),
    });
  }
  if (body.lockFromQuoteId !== undefined) await applyPickupLock(trx, body, riderId, zone, extras, quotes, now);
  const warning = await samePointWarning(trx, zone.zoneId, body);
  // Fable research M1 (contract.json#cardPayments.holdShown): in a zone with card on, each quote names the amount a card
  // booking holds (price less the discount + the hold %, rounded up), shown above the confirm button. Prices and cash quotes are unchanged.
  const holdPct = await shownHoldPercentOf(trx, zone.zoneId);
  if (holdPct !== null) for (const q of quotes) q.cardHold = { amount: { amountMinor: holdAmountOf(Math.max(0, q.total.amountMinor - (q.appliedDiscount?.amount.amountMinor ?? 0)), holdPct), currency: q.total.currency } };
  return { quotes, zoneId: zone.zoneId, serverTime: now.toISOString(), ...(warning ? { warnings: [warning] } : {}) };
}

/**
 * v0.18.222 (contract.json#pickupLock): the fresh answer is already priced and stored exactly as today (`quotes`);
 * when the root answer of `lockFromQuoteId` meets conditions a-d, each category the root also had is compared on
 * riderPays: kept = the stored row takes ALL the root category's money and the root's expiry (its route, pickup and
 * the view's pickupEtaSeconds / availability / walletDebt stay the fresh ones); lowered = the fresh quote unchanged.
 * Every quote of a locked answer remembers the root (lock_root_id), so naming any of them later measures from the
 * same root pickup (no walking the pin away in steps). Anything else: nothing changes, never an error.
 */
async function applyPickupLock(trx: Trx, body: QuoteRequest, riderId: string, zone: { zoneId: string; open: boolean }, extras: PriceExtras, quotes: QuoteView[], now: Date): Promise<void> {
  const root: LockRoot | null = await lockRootOf(trx, body.lockFromQuoteId!, riderId);
  if (root === null) return;
  const check: LockCheck = lockConditions(root.facts, {
    riderId,
    kind: body.kind ?? "live",
    scheduledAt: body.scheduledAt === undefined ? null : new Date(body.scheduledAt).getTime(),
    pickup: body.pickup,
    dropoff: body.dropoff,
    stops: body.stops,
    extras: body as unknown as Record<string, unknown>,
    zoneId: zone.zoneId,
    zoneOpen: zone.open,
    pickupInAirportZone: (extras as { pickupInAirportZone?: boolean }).pickupInAirportZone === true,
    now: now.getTime(),
  });
  if (!check.held) return;
  const { rootQuoteId, maxMeters } = root.facts;
  const meters = Math.round(check.meters);
  for (let i = 0; i < quotes.length; i++) {
    const fresh = quotes[i]!;
    const rootRow = root.byCategory.get(fresh.categoryId);
    if (rootRow === undefined) {
      // A category the root did not have: priced fresh, no priceLock; it still belongs to the locked answer.
      await trx.updateTable("quotes").set({ lock_root_id: rootQuoteId }).where("quote_id", "=", fresh.quoteId).execute();
      continue;
    }
    const result = lockResult(rowRiderPays(rootRow), riderPays(fresh.total.amountMinor, fresh.appliedDiscount?.amount.amountMinor));
    const priceLock: PriceLock = { rootQuoteId, meters, maxMeters, result };
    if (result === "lowered") {
      await trx.updateTable("quotes").set({ lock_root_id: rootQuoteId }).where("quote_id", "=", fresh.quoteId).execute();
      quotes[i] = { ...fresh, priceLock };
      continue;
    }
    await trx
      .updateTable("quotes")
      .set({
        surge_multiplier: rootRow.surge_multiplier,
        price_extras: JSON.stringify(rootRow.price_extras ?? {}),
        currency: rootRow.currency,
        total_minor: rootRow.total_minor,
        fare_lines: JSON.stringify(rootRow.fare_lines),
        driver_earnings_minor: rootRow.driver_earnings_minor,
        pricing_version: rootRow.pricing_version,
        pricing_scope: rootRow.pricing_scope,
        expires_at: rootRow.expires_at,
        lock_root_id: rootQuoteId,
      })
      .where("quote_id", "=", fresh.quoteId)
      .execute();
    await sql`UPDATE quotes SET applied_discount = ${rootRow.applied_discount === null || rootRow.applied_discount === undefined ? null : JSON.stringify(rootRow.applied_discount)}::jsonb WHERE quote_id = ${fresh.quoteId}`.execute(trx);
    const surgeMultiplier = Number(rootRow.surge_multiplier);
    const appliedDiscount = discountViewOf(rootRow);
    const { surge: _freshSurge, appliedDiscount: _freshDiscount, ...rest } = fresh;
    void _freshSurge;
    void _freshDiscount;
    quotes[i] = {
      ...rest,
      total: { amountMinor: Number(rootRow.total_minor), currency: rootRow.currency },
      fareLines: rootRow.fare_lines as FareLine[],
      expiresAt: new Date(rootRow.expires_at).toISOString(),
      surgeMultiplier,
      // The root's surge exactly as the root showed it (multiplier and its end), never re-derived now.
      ...(surgeMultiplier > 1 ? { surge: { multiplier: surgeMultiplier, ...(rootRow.surge_until ? { until: rootRow.surge_until } : {}) } } : {}),
      ...(appliedDiscount ? { appliedDiscount } : {}),
      priceLock,
    };
  }
}

/** Sweeps quotes nobody used, a day after they expired. */
export async function sweepQuotes(db: Db, before: Date): Promise<number> {
  const result = await db.deleteFrom("quotes").where("expires_at", "<", before).where("used_at", "is", null).executeTakeFirst();
  return Number(result.numDeletedRows);
}
