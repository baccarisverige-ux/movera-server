import type { Executor, Trx } from "../db/db.js";
import { haversineKm, type LatLng } from "../maps/routing.js";
import { sameExtras } from "../rules/priceExtras.js";
import type { PricingDocument } from "../rules/fare.js";
import type { QuoteDiscountView } from "../promotions/wire.js";

/**
 * v0.18.222 (contract.json#pickupLock; owner 2026-12-13 "Lower price but 300 m circle"): the rider moved the pin on the
 * confirm sheet and POST /quotes names a quote of the answer shown (`lockFromQuoteId`). The new pickup is always priced
 * as today (one routing call, no extra one); this module only decides, per category, whether the answer is LOCKED to
 * its ROOT (the first answer, never a lock of a lock) and whether the root's money is kept or the fresh one is lower.
 * Never a refusal: any condition not met, meters 0, or a quote that is unknown / another rider's / used / expired
 * leaves the fresh answer exactly as today. Pure decisions first (replayed against fixtures/pickup_lock.json), then
 * the one database read of the root.
 */

/** contract.json#configDefaults.pickupLock.meters. */
export const PICKUP_LOCK_DEFAULT_METERS = 300;
export const PICKUP_LOCK_MAX_METERS = 1000;

/** quoteRules.exactMatch: places compare equal when both latitude and longitude differ by less than 1e-7 degrees. */
export const samePlace = (a: LatLng, b: LatLng): boolean => Math.abs(a.lat - b.lat) < 1e-7 && Math.abs(a.lng - b.lng) < 1e-7;

/** The radius a pricing document itself stores (0-1000, 0 = off), or null when it has none (or an unreadable one). */
export function storedPickupLockMeters(doc: unknown): number | null {
  const value = (doc as { pickupLock?: { meters?: unknown } } | null | undefined)?.pickupLock?.meters;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= PICKUP_LOCK_MAX_METERS ? value : null;
}

/**
 * v0.18.222 (owner 2026-12-13, per-key fallback): the radius = the document's own stored pickupLock.meters, else the
 * COUNTRY STANDARD's stored value, else 300. So a country set to 0 = off is off in every zone that has its own pricing
 * document but never set the radius itself. Pure: the caller hands in the two documents.
 */
export function pickupLockMetersOf(own: unknown, standard: unknown = null): number {
  return storedPickupLockMeters(own) ?? storedPickupLockMeters(standard) ?? PICKUP_LOCK_DEFAULT_METERS;
}

export type PickupLockSource = "own" | "standard" | "default";

/** The straight-line distance in metres (haversine, R = 6371008.8 m, as fixtures/pickup_lock.json). */
export function lockDistanceMeters(a: LatLng, b: LatLng): number {
  return haversineKm(a, b) * 1000;
}

/** What the rider pays for one quote: total − appliedDiscount.amount (0 without a discount; the wallet is not part of a quote). */
export function riderPays(totalMinor: number, discountMinor: number | null | undefined): number {
  return totalMinor - (discountMinor ?? 0);
}

export type LockRootFacts = {
  rootQuoteId: string;
  riderId: string;
  kind: string;
  /** ms since epoch, null for a live ride. */
  scheduledAt: number | null;
  pickup: LatLng;
  dropoff: LatLng;
  stops: LatLng[];
  extras: Record<string, unknown> | null;
  zoneId: string;
  pickupInAirportZone: boolean;
  expiresAt: number;
  /** any quote of the root's answer already booked a trip. */
  used: boolean;
  /** pickupLock.meters of the pricing document version that priced the root. */
  maxMeters: number;
};

export type LockAsk = {
  riderId: string;
  kind: string;
  scheduledAt: number | null;
  pickup: LatLng;
  dropoff: LatLng;
  stops: LatLng[];
  extras: Record<string, unknown>;
  /** the open zone at the new pickup (createQuotes has already refused a pickup in no open zone). */
  zoneId: string | null;
  zoneOpen: boolean;
  pickupInAirportZone: boolean;
  now: number;
};

export type LockWhy = "off" | "root" | "route" | "distance" | "zone" | "airport";
export type LockCheck = { held: true; meters: number } | { held: false; why: LockWhy };

/** Conditions a-d of contract.json#pickupLock.conditions, in that order (meters 0 first: then nothing is looked at). */
export function lockConditions(root: LockRootFacts, ask: LockAsk): LockCheck {
  if (root.maxMeters === 0) return { held: false, why: "off" };
  // a) the rider's, unused, not expired (quoteRules.lifetime: valid while now < expiresAt).
  if (root.riderId !== ask.riderId || root.used || root.expiresAt <= ask.now) return { held: false, why: "root" };
  // b) the same kind, scheduledAt, dropoff, stops (same order) and extras.
  const sameRoute =
    root.kind === ask.kind &&
    root.scheduledAt === ask.scheduledAt &&
    samePlace(root.dropoff, ask.dropoff) &&
    root.stops.length === ask.stops.length &&
    root.stops.every((stop, i) => samePlace(stop, ask.stops[i]!)) &&
    sameExtras(root.extras, ask.extras);
  if (!sameRoute) return { held: false, why: "route" };
  // c) haversine from the ROOT's pickup, at most the radius of the root's pricing document.
  const meters = lockDistanceMeters(root.pickup, ask.pickup);
  if (meters > root.maxMeters) return { held: false, why: "distance" };
  // d) the same price area: the root's open zone, the same airport-zone membership at the pickup.
  if (ask.zoneId !== root.zoneId || !ask.zoneOpen) return { held: false, why: "zone" };
  if (ask.pickupInAirportZone !== root.pickupInAirportZone) return { held: false, why: "airport" };
  return { held: true, meters };
}

/** contract.json#pickupLock.compare: a tie is kept; only a strictly lower fresh price is lowered. */
export function lockResult(rootPays: number, freshPays: number): "kept" | "lowered" {
  return rootPays <= freshPays ? "kept" : "lowered";
}

export type PriceLock = { rootQuoteId: string; meters: number; maxMeters: number; result: "kept" | "lowered" };

type QuoteRow = {
  quote_id: string;
  rider_id: string;
  zone_id: string;
  category_id: string;
  kind: string;
  scheduled_at: Date | null;
  pickup: unknown;
  dropoff: unknown;
  stops: unknown;
  surge_multiplier: string;
  price_extras: unknown;
  currency: string;
  total_minor: string;
  fare_lines: unknown;
  driver_earnings_minor: string;
  pricing_version: number;
  pricing_scope: string | null;
  expires_at: Date;
  used_at: Date | null;
  upgrade_for_trip_id: string | null;
  created_at: Date;
  batch_id: string | null;
  lock_root_id: string | null;
  surge_until: string | null;
  applied_discount?: unknown;
};

export type LockRoot = { facts: LockRootFacts; byCategory: Map<string, QuoteRow> };

type Applied = { source: string; id: string; amountMinor: number; percentOff: number };

function appliedOf(row: QuoteRow): Applied | null {
  const value = row.applied_discount;
  return value !== null && typeof value === "object" ? (value as Applied) : null;
}

/** riderPays of a stored quote. */
export function rowRiderPays(row: QuoteRow): number {
  return riderPays(Number(row.total_minor), appliedOf(row)?.amountMinor);
}

/** The Quote.appliedDiscount of a stored quote (as quoteDiscounter answers it), or null. */
export function discountViewOf(row: QuoteRow): QuoteDiscountView | null {
  const a = appliedOf(row);
  return a === null ? null : ({ source: a.source, id: a.id, amount: { amountMinor: a.amountMinor, currency: row.currency }, percentOff: a.percentOff, paidBy: "movera" } as QuoteDiscountView);
}

/** The pricing document version that priced a quote (its scope's history), or null. */
async function pricingOf(ex: Executor, quote: { zone_id: string; pricing_version: number; pricing_scope: string | null }): Promise<PricingDocument | null> {
  const row = await ex.selectFrom("config_history").select("document").where("doc", "=", "pricing").where("zone_id", "=", quote.pricing_scope ?? quote.zone_id).where("version", "=", quote.pricing_version).executeTakeFirst();
  return (row?.document as PricingDocument | undefined) ?? null;
}

/**
 * The radius for a root: the pricing document version that priced it (its own stored value); else, when that was a
 * zone's own document, the country standard's pricing document as it was live when the root was made (the highest
 * version published at or before the root's created_at); else 300.
 */
async function rootMaxMeters(ex: Executor, root: QuoteRow): Promise<number> {
  const own = await pricingOf(ex, root);
  const ownMeters = storedPickupLockMeters(own);
  if (ownMeters !== null) return ownMeters;
  const scope = root.pricing_scope ?? root.zone_id;
  if (scope.startsWith("standard-")) return PICKUP_LOCK_DEFAULT_METERS;
  const zone = await ex.selectFrom("zones").select("country").where("zone_id", "=", root.zone_id).executeTakeFirst();
  if (zone === undefined) return PICKUP_LOCK_DEFAULT_METERS;
  const standard = await ex
    .selectFrom("config_history")
    .select("document")
    .where("doc", "=", "pricing")
    .where("zone_id", "=", `standard-${zone.country}`)
    .where("published_at", "<=", new Date(root.created_at))
    .orderBy("version", "desc")
    .limit(1)
    .executeTakeFirst();
  return pickupLockMetersOf(own, standard?.document ?? null);
}

/**
 * The ROOT answer of `lockFromQuoteId`, or null (unknown quote, an upgrade price, a root swept away): then the answer
 * is priced as today. The root is the named quote's lock root when it was itself locked, else the named quote; its
 * answer is every quote of its batch. The batch rows are read FOR SHARE, so a booking of a root quote (POST /trips
 * reads it FOR UPDATE) and this lock are serialized: the lock sees the root either unused or used, never half.
 */
export async function lockRootOf(trx: Trx, lockFromQuoteId: string, riderId: string): Promise<LockRoot | null> {
  const named = (await trx.selectFrom("quotes").selectAll().where("quote_id", "=", lockFromQuoteId).executeTakeFirst()) as QuoteRow | undefined;
  // Another rider's quote is treated exactly as an unknown id: one read, no lock taken on their rows, the same answer.
  if (named === undefined || named.rider_id !== riderId) return null;
  const rootId = named.lock_root_id ?? named.quote_id;
  const root = (await trx.selectFrom("quotes").selectAll().where("quote_id", "=", rootId).forShare().executeTakeFirst()) as QuoteRow | undefined;
  if (root === undefined || root.upgrade_for_trip_id !== null) return null;
  const rows = (
    root.batch_id === null
      ? [root]
      : ((await trx.selectFrom("quotes").selectAll().where("batch_id", "=", root.batch_id).orderBy("quote_id").forShare().execute()) as QuoteRow[])
  ).filter((row) => row.upgrade_for_trip_id === null);
  const byCategory = new Map(rows.map((row) => [row.category_id, row]));
  const extras = (root.price_extras ?? null) as Record<string, unknown> | null;
  return {
    byCategory,
    facts: {
      rootQuoteId: root.quote_id,
      riderId: root.rider_id,
      kind: root.kind,
      scheduledAt: root.scheduled_at === null ? null : new Date(root.scheduled_at).getTime(),
      pickup: root.pickup as LatLng,
      dropoff: root.dropoff as LatLng,
      stops: (root.stops as LatLng[] | null) ?? [],
      extras,
      zoneId: root.zone_id,
      pickupInAirportZone: extras?.["pickupInAirportZone"] === true,
      expiresAt: new Date(root.expires_at).getTime(),
      used: rows.some((row) => row.used_at !== null),
      maxMeters: await rootMaxMeters(trx, root),
    },
  };
}

/**
 * v0.18.222 (contract.json#pickupLock.adminRead, review 2026-12-13): GET /admin/config/pricing always shows
 * pickupLock { meters, source }: "own" = the document shown stores it; "standard" = it comes from the country standard
 * (a zone shown from the standard, or a zone's own document without the key while the standard's live document has
 * one); "default" = nobody stores it (300). Served only: nothing is written, source is never stored, and history /
 * restore / publish keep the stored documents exactly as they are.
 */
export async function servedPickupLock<T extends { doc: string; document: unknown; usesStandard?: boolean }>(ex: Executor, view: T, scopeKey: string): Promise<T> {
  if (view.doc !== "pricing" || view.document === null || typeof view.document !== "object") return view;
  const document = view.document as Record<string, unknown>;
  const own = storedPickupLockMeters(document);
  let served: { meters: number; source: PickupLockSource };
  if (own !== null) served = { meters: own, source: view.usesStandard === true ? "standard" : "own" };
  else if (scopeKey.startsWith("standard-")) served = { meters: PICKUP_LOCK_DEFAULT_METERS, source: "default" };
  else {
    const zone = await ex.selectFrom("zones").select("country").where("zone_id", "=", scopeKey).executeTakeFirst();
    const standard = zone === undefined ? undefined : await ex.selectFrom("config_live").select("document").where("doc", "=", "pricing").where("zone_id", "=", `standard-${zone.country}`).executeTakeFirst();
    const fromStandard = storedPickupLockMeters(standard?.document);
    served = fromStandard !== null ? { meters: fromStandard, source: "standard" } : { meters: PICKUP_LOCK_DEFAULT_METERS, source: "default" };
  }
  return { ...view, document: { ...document, pickupLock: served } };
}

/**
 * v0.18.222 amended 2026-12-14 (contract.json#pickupLock.circle; owner order "On set location, put like circle of 300
 * meters ... It only make a call after 300 meters"): may POST /trips book the quote at a pickup moved from its own?
 * `origin` = the quote's pickup (its ROOT's pickup when the quote was itself made by a lock, so the circle never walks),
 * `meters` = the radius stored with the quote (0 = off). The same price area = the open zone at the new pickup is the
 * quote's, and so is its airport-zone membership. Pure: the caller hands in the zone and airport facts.
 */
export type CircleQuote = { origin: LatLng; meters: number; zoneId: string; pickupInAirportZone: boolean };
export type CircleAsk = { pickup: LatLng; zoneId: string | null; zoneOpen: boolean; pickupInAirportZone: boolean };
export type CircleCheck = { ok: true; meters: number } | { ok: false; why: "off" | "distance" | "zone" | "airport" };
export function circleBooking(quote: CircleQuote, ask: CircleAsk): CircleCheck {
  if (samePlace(quote.origin, ask.pickup) && ask.zoneId === quote.zoneId && ask.zoneOpen && ask.pickupInAirportZone === quote.pickupInAirportZone) return { ok: true, meters: 0 };
  if (quote.meters <= 0) return { ok: false, why: "off" };
  const meters = lockDistanceMeters(quote.origin, ask.pickup);
  if (meters > quote.meters) return { ok: false, why: "distance" };
  if (ask.zoneId !== quote.zoneId || !ask.zoneOpen) return { ok: false, why: "zone" };
  if (ask.pickupInAirportZone !== quote.pickupInAirportZone) return { ok: false, why: "airport" };
  return { ok: true, meters };
}

/**
 * v0.18.222 amended 2026-12-14 (contract.json#pickupLock.circle.quoteField): the radius of a quote made now with the
 * live pricing document `doc` of `scope` (a zone id or standard-<country>): its own stored value, else (a zone's own
 * document) the country standard's live stored value, else 300.
 */
export async function quotePickupLockMeters(ex: Executor, zoneId: string, scope: string, doc: unknown): Promise<number> {
  const own = storedPickupLockMeters(doc);
  if (own !== null) return own;
  if (scope.startsWith("standard-")) return PICKUP_LOCK_DEFAULT_METERS;
  const zone = await ex.selectFrom("zones").select("country").where("zone_id", "=", zoneId).executeTakeFirst();
  if (zone === undefined) return PICKUP_LOCK_DEFAULT_METERS;
  const standard = await ex.selectFrom("config_live").select("document").where("doc", "=", "pricing").where("zone_id", "=", `standard-${zone.country}`).executeTakeFirst();
  return pickupLockMetersOf(null, standard?.document ?? null);
}
