import { sql } from "kysely";
import { contract } from "../contract/contract.js";
import { liveDocument } from "../config/service.js";
import { archivedTypes } from "../pricing/archivedTypes.js";
import type { Executor, Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { offerCounts, offerPlace } from "../drivers/fixAge.js";

import { dispatchKm } from "../dispatch/engine.js";
import { startSearch, stopSearch } from "../dispatch/runtime.js";
import { ApiError, badRequest } from "../http/errors.js";
import { newId } from "../ids.js";
import { FareError, priceFare, type PricingDocument } from "../rules/fare.js";
import { commissionOf } from "../rules/commission.js";
import { nextStatus } from "../rules/transitions.js";
import { surgeFor, type DocSurge } from "../pricing/surge.js";
import type { PriceExtras } from "../rules/priceExtras.js";
import { DRIVER_ASSIGNED } from "../rules/transitions.js";
import { NOT_HELD } from "../reservations/view.js";
import { applyCommand, expectVersion, lockOwnTrip } from "./commands.js";
import { tripProjection } from "./projection.js";
import { bookingRulesFor } from "./ride.js";

/**
 * v0.18.186 (contract.json#upgradeWhileSearching; owner 2026-11-29 "Everything now", upgrade rule "If movera suggest
 * priority if comfort suggest premium if xl suggest only add price if babyseat suggest add price if others suggest the
 * next hight price", correction "Premium ask to add money"): while a live pay-in-car ride is searching or offered, the
 * rider gets a short-lived price to switch to a higher category, and may confirm it.
 */

type Offer = { on: boolean; validitySeconds: number; ladder: Record<string, string> };
type Popup = { seconds: number; sound: boolean };
type DispatchShape = { upgradeOffer?: Partial<Offer>; upgradePopup?: Partial<Popup>; waiting?: Array<{ kind?: string; on?: boolean; afterMin?: number }> };
const DEFAULTS = (contract as unknown as { configDefaults: { dispatch: { zone: { upgradeOffer: Offer; upgradePopup: Popup; waiting: Array<{ kind: string; on: boolean; afterMin: number }> } } } }).configDefaults.dispatch.zone;
const SCORE = (contract as unknown as { dispatch: { score: { pickupKmh: number } } }).dispatch.score;
const CATEGORY_ID = /^[a-z][a-z0-9_]{1,31}$/;

/** DispatchDocument.upgradeOffer with the contract defaults; a missing or wrong value reads as its default. */
export function upgradeOfferOf(doc: DispatchShape | null | undefined): Offer {
  const d = DEFAULTS.upgradeOffer;
  const v = doc?.upgradeOffer;
  const ladder: Record<string, string> = { ...d.ladder };
  if (v?.ladder && typeof v.ladder === "object") {
    for (const [from, to] of Object.entries(v.ladder)) if (CATEGORY_ID.test(from) && typeof to === "string" && (["raise", "none", "next"].includes(to) || CATEGORY_ID.test(to))) ladder[from] = to;
  }
  const secs = v?.validitySeconds;
  return {
    on: typeof v?.on === "boolean" ? v.on : d.on,
    validitySeconds: typeof secs === "number" && Number.isInteger(secs) && secs >= 10 && secs <= 120 ? secs : d.validitySeconds,
    ladder,
  };
}

/**
 * v0.18.191 (contract.json#cancelFreeAnyTime.popup; owner 2026-11-30 mockup v3 "Yes, build"): the floating card's
 * count-down seconds (10-120) and sound switch; a missing or wrong value reads as its default (25 s, sound on).
 */
export function upgradePopupOf(doc: DispatchShape | null | undefined): Popup {
  const d = DEFAULTS.upgradePopup;
  const v = doc?.upgradePopup;
  const secs = v?.seconds;
  return {
    seconds: typeof secs === "number" && Number.isInteger(secs) && secs >= 10 && secs <= 120 ? secs : d.seconds,
    sound: typeof v?.sound === "boolean" ? v.sound : d.sound,
  };
}

/** Seconds from the search start when the offer starts: the zone's `upgrade` waiting step; null = step off. */
export function upgradeAfterSec(doc: DispatchShape | null | undefined): number | null {
  const steps = Array.isArray(doc?.waiting) ? doc!.waiting! : DEFAULTS.waiting;
  const step = steps.find((w) => w.kind === "upgrade");
  if (!step || step.on !== true || typeof step.afterMin !== "number") return null;
  return Math.max(0, step.afterMin * 60);
}

export type UpgradeQuote =
  | { kind: "raise"; tripId: string; fromCategoryId: string }
  | {
      kind: "category";
      tripId: string;
      fromCategoryId: string;
      toCategoryId: string;
      upgradeQuoteId: string;
      fare: { amountMinor: number; currency: string };
      difference: { amountMinor: number; currency: string };
      etaMinutes: number | null;
      expiresAt: string;
      validitySeconds: number;
      popup?: Popup;
    };

const notOffered = (why: string) => new ApiError("conflict", "No upgrade is offered for this ride.", { reason: "upgrade_not_offered", details: [why] });

type Raise = { code: string; amount: { amountMinor: number; currency: string } };
const raisesOf = (trip: TripRow): Raise[] => ((trip.fare_lines as Raise[] | null) ?? []).filter((l) => l.code === "rider_raise");

/** The trip's route priced for one category now (the zone's live pricing and surge), or null when not offered. */
function priceFor(pricing: PricingDocument, trip: TripRow, categoryId: string, surgeMultiplier: number) {
  const cat = pricing.categories[categoryId];
  if (cat === undefined || !cat.enabled) return null;
  try {
    return priceFare(pricing, {
      categoryId,
      km: Number(trip.distance_meters ?? 0) / 1000,
      minutes: Number(trip.duration_seconds ?? 0) / 60,
      kind: trip.kind as "live",
      stopWaitSeconds: ((trip.stops as unknown[]) ?? []).map(() => 0),
      surgeMultiplier,
      ...((trip.price_extras as PriceExtras | null) ?? {}),
    });
  } catch (error) {
    if (error instanceof FareError) return null;
    throw error;
  }
}

/** The nearest free online driver approved for the category, by the dispatch eta formula; null when none. */
async function etaMinutesFor(ex: Executor, trip: Pick<TripRow, "pickup" | "zone_id">, categoryId: string, now: Date): Promise<number | null> {
  const seconds = await pickupEtaSecondsFor(ex, trip, categoryId, now);
  return seconds === null ? null : Math.max(1, Math.floor(seconds / 60 + 0.5));
}

/**
 * route-eta-2026-12-01 (owner: "N min" before booking from the nearest available driver, never a constant): seconds for
 * the nearest free online driver approved for the category to reach the pickup (the dispatch road estimate: km x road
 * factor at the pickup speed; no Google call per candidate, the daily budget is kept for road lines); null when none.
 * v0.18.204 (contract.json#livePickupEta): the read and the maths are split (freeDriverRows + nearestPickupEta) so
 * GET /rider/pickup-eta uses the very same rule; for the same pickup, category and moment both give the same number.
 */
export async function pickupEtaSecondsFor(ex: Executor, trip: Pick<TripRow, "pickup" | "zone_id">, categoryId: string, now: Date): Promise<number | null> {
  const rows = await freeDriverRows(ex, trip.zone_id, now, categoryId);
  return nearestPickupEta(rows, trip.pickup as { lat: number; lng: number }, categoryId)?.seconds ?? null;
}

/** One free online driver of the zone as the pickup ETA needs him (never sent to an app). */
export type FreeDriverRow = { lat: number; lng: number; measured_at: Date; categories: string[]; car: string[] | null; car_status: string | null };

/**
 * The zone's free online drivers (active, online, in the zone, a fix measured in the last DISPATCH_FIX_MAX_AGE_SECONDS,
 * no assigned trip); with `categoryId` only those approved for it (the quote's read), without it all categories in one read.
 */
export async function freeDriverRows(ex: Executor, zoneId: string, now: Date, categoryId?: string): Promise<FreeDriverRow[]> {
  // Owner 26 Dec ("Newest rough place, as today"; Fable round 10, O1): the good place while it counts, else the newest
  // rough place heard in the last 300 s (fixAge.ts offerPlace), the same place the offers use.
  const from = offerPlace(now);
  let query = ex
    .selectFrom("drivers")
    .innerJoin("driver_locations", "driver_locations.driver_id", "drivers.driver_id")
    .leftJoin("vehicles", "vehicles.vehicle_id", "drivers.vehicle_id")
    .select([from.lat.as("lat"), from.lng.as("lng"), from.measuredAt.as("measured_at"), "drivers.category_ids as categories", "vehicles.category_ids as car", "vehicles.status as car_status"])
    .where("drivers.account_status", "=", "active")
    .where("drivers.online_status", "=", "online");
  if (categoryId !== undefined) query = query.where(sql<boolean>`${categoryId} = ANY(drivers.category_ids)`);
  return (await query
    .where(sql<boolean>`${zoneId} = ANY(drivers.zone_ids)`)
    .where(offerCounts(now))
    .where(({ not, exists, selectFrom }) => not(exists(selectFrom("trips").select(sql`1`.as("one")).whereRef("trips.driver_id", "=", "drivers.driver_id").where("trips.status", "in", [...DRIVER_ASSIGNED]).where(NOT_HELD))))
    .execute()) as unknown as FreeDriverRow[];
}

/** The nearest row free for the category, by the dispatch eta formula: its seconds and its fix time; null when none. */
export function nearestPickupEta(rows: readonly FreeDriverRow[], pickup: { lat: number; lng: number }, categoryId: string): { seconds: number; fixAt: Date } | null {
  let best: number | null = null;
  let fixAt: Date | null = null;
  for (const r of rows) {
    if (!((r.categories as string[] | null) ?? []).includes(categoryId)) continue;
    const car = (r.car as string[] | null) ?? [];
    if (r.car_status !== null && (r.car_status !== "approved" || (car.length > 0 && !car.includes(categoryId)))) continue;
    const km = dispatchKm({ lat: r.lat, lng: r.lng }, pickup);
    if (best === null || km < best) {
      best = km;
      fixAt = new Date(r.measured_at);
    }
  }
  return best === null ? null : { seconds: Math.max(60, Math.round((best / SCORE.pickupKmh) * 3600)), fixAt: fixAt! };
}

/** The target of the ladder for this trip: a category id with its price, "raise", or null (no offer). */
function targetOf(offer: Offer, pricing: PricingDocument, trip: TripRow, archived: ReadonlySet<string>, surge: (c: string) => number): { kind: "raise" } | { kind: "category"; categoryId: string } | null {
  const from = trip.category_id;
  const step = offer.ladder[from] ?? "next";
  if (step === "none") return null;
  if (step === "raise") return { kind: "raise" };
  const current = Number(trip.fare_minor);
  const raised = raisesOf(trip).reduce((a, l) => a + l.amount.amountMinor, 0);
  if (step !== "next") {
    if (step === from || archived.has(step)) return null;
    const p = priceFor(pricing, trip, step, surge(step));
    return p && p.total.amountMinor + raised > current ? { kind: "category", categoryId: step } : null;
  }
  let best: { categoryId: string; total: number } | null = null;
  for (const id of Object.keys(pricing.categories)) {
    if (id === from || archived.has(id)) continue;
    const p = priceFor(pricing, trip, id, surge(id));
    if (!p || p.total.amountMinor + raised <= current) continue;
    if (best === null || p.total.amountMinor < best.total) best = { categoryId: id, total: p.total.amountMinor };
  }
  return best ? { kind: "category", categoryId: best.categoryId } : null;
}

/** POST /trips/{tripId}/upgrade-quote (contract.json#upgradeWhileSearching.quote). */
export async function upgradeQuote(trx: Trx, riderId: string, tripId: string, now: Date, context?: "cancel_sheet"): Promise<UpgradeQuote> {
  const trip = await lockOwnTrip(trx, tripId, { actor: "rider", subjectId: riderId });
  if (nextStatus(trip.status as never, "upgrade_category", "rider", trip.kind) === null) {
    throw new ApiError("invalid_transition", `A ${trip.status} ride cannot be upgraded.`, { reason: "upgrade_not_searching", projection: tripProjection(trip, "rider") });
  }
  if (trip.kind !== "live") throw notOffered("booked_ride");
  // RULE D (owner 2026-11-19): pay in the car only.
  if (trip.payment_method !== "cash") throw notOffered("payment_method");
  const dispatch = (await liveDocument<DispatchShape>(trx, "dispatch", trip.zone_id))?.document ?? null;
  const offer = upgradeOfferOf(dispatch);
  const afterSec = upgradeAfterSec(dispatch);
  // v0.18.191 (owner 2026-11-30 "Also can show at any Time when try to cancel"): from the cancel sheet the offer is
  // there at any time while searching; only upgradeOffer.on and the ladder apply (not the `upgrade` step's timing).
  const anyTime = context === "cancel_sheet";
  if (!offer.on || (afterSec === null && !anyTime)) throw notOffered("off");
  const started = trip.search_started_at ?? trip.created_at;
  const availableAt = new Date(new Date(started).getTime() + (afterSec ?? 0) * 1000);
  if (!anyTime && availableAt.getTime() > now.getTime()) {
    throw new ApiError("conflict", "The upgrade is not offered yet.", { reason: "upgrade_not_yet", retryAfterSeconds: Math.ceil((availableAt.getTime() - now.getTime()) / 1000), details: [`availableAt=${availableAt.toISOString()}`] });
  }
  const pricing = await liveDocument<PricingDocument>(trx, "pricing", trip.zone_id);
  if (pricing === null) throw notOffered("pricing");
  const docSurge = (pricing.document as unknown as { surge?: DocSurge }).surge;
  const surges = new Map<string, number>();
  for (const id of Object.keys(pricing.document.categories)) surges.set(id, (await surgeFor(trx, trip.zone_id, docSurge, id, now)).multiplier);
  const target = targetOf(offer, pricing.document, trip, await archivedTypes(trx), (c) => surges.get(c) ?? 1);
  if (target === null) throw notOffered("ladder");
  if (target.kind === "raise") return { kind: "raise", tripId, fromCategoryId: trip.category_id };
  const fare = priceFor(pricing.document, trip, target.categoryId, surges.get(target.categoryId) ?? 1)!;
  const raises = raisesOf(trip);
  const raised = raises.reduce((a, l) => a + l.amount.amountMinor, 0);
  const newFare = fare.total.amountMinor + raised;
  const expiresAt = new Date(now.getTime() + offer.validitySeconds * 1000);
  const quoteId = newId("qte", now.getTime());
  await trx
    .insertInto("quotes")
    .values({
      quote_id: quoteId,
      rider_id: riderId,
      zone_id: trip.zone_id,
      category_id: target.categoryId,
      kind: trip.kind,
      scheduled_at: null,
      pickup: JSON.stringify(trip.pickup),
      dropoff: JSON.stringify(trip.dropoff),
      stops: JSON.stringify(trip.stops ?? []),
      distance_meters: trip.distance_meters ?? 0,
      duration_seconds: trip.duration_seconds ?? 0,
      route_source: "estimate",
      route_polyline: trip.route_polyline ?? null,
      surge_multiplier: fare.surgeMultiplier,
      price_extras: JSON.stringify(trip.price_extras ?? {}),
      currency: fare.total.currency,
      total_minor: fare.total.amountMinor,
      fare_lines: JSON.stringify(fare.fareLines),
      driver_earnings_minor: fare.driverEarnings.amountMinor,
      pricing_version: pricing.version,
      pricing_scope: pricing.scope,
      payment_method: trip.payment_method,
      expires_at: expiresAt,
      used_at: null,
      created_at: now,
      upgrade_for_trip_id: tripId,
    } as never)
    .execute();
  return {
    kind: "category",
    tripId,
    fromCategoryId: trip.category_id,
    toCategoryId: target.categoryId,
    upgradeQuoteId: quoteId,
    fare: { amountMinor: newFare, currency: trip.currency },
    difference: { amountMinor: newFare - Number(trip.fare_minor), currency: trip.currency },
    etaMinutes: await etaMinutesFor(trx, trip, target.categoryId, now),
    expiresAt: expiresAt.toISOString(),
    validitySeconds: offer.validitySeconds,
    // v0.18.191: the in-search ask (no context) carries the floating card's settings; the cancel sheet's does not.
    ...(anyTime ? {} : { popup: upgradePopupOf(dispatch) }),
  };
}

/** POST /trips/{tripId}/upgrade (contract.json#upgradeWhileSearching.confirm and .races). */
export async function confirmUpgrade(trx: Trx, riderId: string, tripId: string, body: { expectedVersion?: unknown; upgradeQuoteId?: unknown }, now: Date): Promise<TripRow> {
  // The trip row first (the same lock as accept), so a driver's accept and this switch never both win; someone else's
  // trip is 404 before the body is read (owner-scoped route).
  const trip = await lockOwnTrip(trx, tripId, { actor: "rider", subjectId: riderId });
  if (typeof body.expectedVersion !== "number" || !Number.isInteger(body.expectedVersion) || body.expectedVersion < 1 || typeof body.upgradeQuoteId !== "string" || body.upgradeQuoteId === "") {
    throw badRequest("Send expectedVersion and upgradeQuoteId.", "invalid_body");
  }
  const quote = await trx.selectFrom("quotes").selectAll().where("quote_id", "=", body.upgradeQuoteId).forUpdate().executeTakeFirst();
  const q = quote as (typeof quote & { upgrade_for_trip_id?: string | null }) | undefined;
  if (q === undefined || q.rider_id !== riderId || q.upgrade_for_trip_id !== tripId) throw new ApiError("not_found", "No such upgrade price.", { reason: "upgrade_quote_not_found" });
  // Fable 3a (RULE D, upgradeWhileSearching.payment): ride no longer pay-in-car; proper reason comes with 0.18.226.
  // Nothing changes and nothing is held; a new upgrade-quote then answers upgrade_not_offered (payment_method).
  if (trip.payment_method !== "cash") throw new ApiError("conflict", "This upgrade price ran out. Ask for a new one.", { reason: "upgrade_quote_expired" });
  if (nextStatus(trip.status as never, "upgrade_category", "rider", trip.kind) === null) {
    const accepted = trip.driver_id !== null;
    throw new ApiError("invalid_transition", accepted ? "A driver accepted the ride first; it keeps its category and price." : `A ${trip.status} ride cannot be upgraded.`, { reason: accepted ? "driver_already_accepted" : "upgrade_not_searching", projection: tripProjection(trip, "rider") });
  }
  expectVersion(trip, body.expectedVersion, "rider");
  if (q.used_at !== null) throw new ApiError("conflict", "This upgrade price was already used.", { reason: "upgrade_quote_used" });
  if (q.expires_at.getTime() <= now.getTime()) throw new ApiError("conflict", "This upgrade price ran out. Ask for a new one.", { reason: "upgrade_quote_expired" });
  const raises = raisesOf(trip);
  const raised = raises.reduce((a, l) => a + l.amount.amountMinor, 0);
  const lines = [...((q.fare_lines as unknown[]) ?? []), ...raises];
  const fareMinor = Number(q.total_minor) + raised;
  const earnings = Number(q.driver_earnings_minor) + raised;
  const kept = (trip.booking_rules as Record<string, unknown> | null) ?? {};
  const fresh = await bookingRulesFor(trx, trip.zone_id, trip.kind, q.category_id, null, kept["walletFirst"] !== false);
  // The trip's PIN and wallet choice stay as booked; the category's waiting and cancel terms are the new category's.
  const rules = { ...fresh, ...(kept["pin"] !== undefined ? { pin: kept["pin"] } : {}), walletFirst: kept["walletFirst"] !== false };
  // The open offers carry the old category and price: withdrawn. The new category's drivers are other drivers.
  await stopSearch(trx, trip, now);
  await trx.updateTable("searches").set({ state: sql`state - 'asked'` }).where("trip_id", "=", tripId).execute();
  await trx.updateTable("quotes").set({ used_at: now }).where("quote_id", "=", q.quote_id).execute();
  const upgraded = await applyCommand(trx, trip, {
    command: "upgrade_category",
    actor: "rider",
    now,
    set: {
      category_id: q.category_id,
      fare_minor: fareMinor,
      fare_lines: JSON.stringify(lines),
      booked_fare_minor: Number(q.total_minor),
      // Fable money check 2026-12-29 fault 10 (contract.json#onTrip.routeChange.rebookedPrice): the new price is of the
      // route as it is now, so earlier route changes are inside it; the early-end cap must not count them again.
      route_delta_minor: 0,
      driver_earnings_minor: earnings,
      commission_minor: commissionOf(fareMinor, lines, earnings, 0, 0),
      surge_multiplier: q.surge_multiplier,
      pricing_version: q.pricing_version,
      pricing_scope: q.pricing_scope,
      booking_rules: JSON.stringify(rules),
      upgraded_from_category_id: trip.upgraded_from_category_id ?? trip.category_id,
      upgraded_at: now,
      search_step: null,
      // The rider keeps his place: search_started_at is not touched.
    },
  });
  await startSearch(trx, upgraded, now);
  return upgraded;
}
