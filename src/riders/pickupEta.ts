import { contract } from "../contract/contract.js";
import { liveDocument } from "../config/service.js";
import { archivedTypes } from "../pricing/archivedTypes.js";
import { zoneAt } from "../config/zoneLookup.js";
import type { Executor } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { byCatalogOrder } from "../quotes/service.js";
import type { PricingDocument } from "../rules/fare.js";
import { freeDriverRows, nearestPickupEta, type FreeDriverRow } from "../trips/upgrade.js";

/**
 * v0.18.204 (contract.json#livePickupEta; Fable live ETA steps 1-2): GET /rider/pickup-eta, the live pickup ETA per
 * category while the rider looks at Choose your ride. The figure is the quote's own (pickupEtaSecondsFor's read and
 * maths: freeDriverRows + nearestPickupEta), so for the same pickup, category and moment it equals
 * Quote.pickupEtaSeconds. Each server copy keeps the zone's free drivers (all categories, one read) for cacheSeconds
 * and works the ETA out per request from the exact pickup, in memory. No Google call, no driver id or position in
 * the answer, nothing about drivers in the log.
 */

type Range = { min: number; max: number; default: number };
type Rules = { cacheSeconds: number; perSessionPerMinute: number; pollFloorSeconds: number; settingRanges: Record<"pollAfterSeconds" | "staleAfterSeconds" | "freshFixSeconds", Range> };
const RULES = (contract as unknown as { livePickupEta: Rules }).livePickupEta;
const DEFAULTS = (contract as unknown as { configDefaults: { livePickupEta: LivePickupEtaSettings } }).configDefaults.livePickupEta;

export type LivePickupEtaSettings = { on: boolean; pollAfterSeconds: number; staleAfterSeconds: number; freshFixSeconds: number };

/** The zone's DispatchDocument.livePickupEta (own, else its country standard's); a missing or out-of-range value reads as its default. */
export async function livePickupEtaSettings(ex: Executor, zoneId: string): Promise<LivePickupEtaSettings> {
  const live = await liveDocument<{ livePickupEta?: Record<string, unknown> }>(ex, "dispatch", zoneId);
  const raw = live?.document.livePickupEta ?? {};
  const pick = (k: keyof Rules["settingRanges"]): number => {
    const v = raw[k];
    const r = RULES.settingRanges[k];
    return typeof v === "number" && Number.isInteger(v) && v >= r.min && v <= r.max ? v : r.default;
  };
  let poll = pick("pollAfterSeconds");
  let stale = pick("staleAfterSeconds");
  // contract.json#livePickupEta.setting: staleAfterSeconds must be greater than pollAfterSeconds; a pair that is not reads as the defaults.
  if (stale <= poll) [poll, stale] = [DEFAULTS.pollAfterSeconds, DEFAULTS.staleAfterSeconds];
  return { on: raw["on"] === true, pollAfterSeconds: Math.max(RULES.pollFloorSeconds, poll), staleAfterSeconds: stale, freshFixSeconds: pick("freshFixSeconds") };
}

let reads = 0;
/** For tests and the load check: how many free-driver reads this process made for the endpoint. */
export const driverReadCount = (): number => reads;

/** Per server copy: the zone's free drivers for `ms`; riders of the zone asking meanwhile share one read (also while it runs). */
export class PickupEtaCache {
  private readonly zones = new Map<string, { until: number; rows: Promise<FreeDriverRow[]> }>();
  constructor(readonly ms: number = RULES.cacheSeconds * 1000) {}

  rows(ex: Executor, zoneId: string, now: Date): Promise<FreeDriverRow[]> {
    const at = now.getTime();
    const kept = this.zones.get(zoneId);
    if (kept !== undefined && kept.until > at) return kept.rows;
    for (const [k, v] of this.zones) if (v.until <= at) this.zones.delete(k);
    reads += 1;
    const rows = freeDriverRows(ex, zoneId, now);
    const entry = { until: at + this.ms, rows };
    this.zones.set(zoneId, entry);
    // A failed read is not kept: the next rider reads again.
    rows.catch(() => {
      if (this.zones.get(zoneId) === entry) this.zones.delete(zoneId);
    });
    return rows;
  }

  private types: { until: number; read: Promise<Set<string>> } | null = null;
  /** The archived car types, kept as long as the drivers: one read per server copy and period, not one per rider. */
  archived(ex: Executor, now: Date): Promise<Set<string>> {
    const at = now.getTime();
    if (this.types !== null && this.types.until > at) return this.types.read;
    const entry = { until: at + this.ms, read: archivedTypes(ex) };
    this.types = entry;
    entry.read.catch(() => {
      if (this.types === entry) this.types = null;
    });
    return entry.read;
  }
}

/** contract.json#livePickupEta.rateLimit: at most perSessionPerMinute calls per session per minute on this copy; GET only, this route only. */
export class SessionMinuteLimit {
  private readonly windows = new Map<string, { start: number; count: number }>();
  constructor(readonly limit: number = RULES.perSessionPerMinute, readonly windowMs = 60_000) {}

  take(sessionId: string, now: Date): void {
    const at = now.getTime();
    if (this.windows.size > 10_000) for (const [k, v] of this.windows) if (at - v.start >= this.windowMs) this.windows.delete(k);
    let w = this.windows.get(sessionId);
    if (w === undefined || at - w.start >= this.windowMs) {
      w = { start: at, count: 0 };
      this.windows.set(sessionId, w);
    }
    if (w.count >= this.limit) {
      const wait = Math.max(1, Math.ceil((w.start + this.windowMs - at) / 1000));
      throw new ApiError("rate_limited", "Too many requests. Wait a moment and try again.", { reason: "too_many_requests", retryAfterSeconds: wait });
    }
    w.count += 1;
  }
}

type Entry = { categoryId: string; etaSeconds: number | null; source: "live" | "estimate"; measuredAt?: string };
export type PickupEtaAnswer = { serverTime: string; pollAfterSeconds: number; staleAfterSeconds: number; categories: Entry[] };

export async function pickupEta(ex: Executor, pickup: { lat: number; lng: number }, now: Date, cache: PickupEtaCache): Promise<PickupEtaAnswer> {
  const zone = await zoneAt(ex, pickup);
  if (zone === null || !zone.open) throw new ApiError("forbidden", "Movera is not available here yet.", { reason: "service_not_available" });
  const pricing = await liveDocument<PricingDocument>(ex, "pricing", zone.zoneId);
  if (pricing === null) throw new ApiError("unavailable", "Prices are not set for this area yet.", { reason: "pricing_not_published", retryAfterSeconds: 60 });
  const settings = await livePickupEtaSettings(ex, zone.zoneId);
  const archived = await cache.archived(ex, now);
  const categories = Object.keys(pricing.document.categories).filter((c) => pricing.document.categories[c]?.enabled && !archived.has(c)).sort(byCatalogOrder);
  const serverTime = now.toISOString();
  const head = { serverTime, pollAfterSeconds: settings.pollAfterSeconds, staleAfterSeconds: settings.staleAfterSeconds };
  // Off: no driver read; the app should not even call (RiderAppConfig.features.livePickupEta is false).
  if (!settings.on) return { ...head, categories: categories.map((categoryId) => ({ categoryId, etaSeconds: null, source: "estimate" })) };
  const rows = await cache.rows(ex, zone.zoneId, now);
  const freshFrom = now.getTime() - settings.freshFixSeconds * 1000;
  return {
    ...head,
    categories: categories.map((categoryId): Entry => {
      const best = nearestPickupEta(rows, pickup, categoryId);
      if (best === null) return { categoryId, etaSeconds: null, source: "live", measuredAt: serverTime };
      // Live only on a fix at most freshFixSeconds old at this computation (contract.json#livePickupEta.live).
      return best.fixAt.getTime() >= freshFrom ? { categoryId, etaSeconds: best.seconds, source: "live", measuredAt: serverTime } : { categoryId, etaSeconds: best.seconds, source: "estimate" };
    }),
  };
}

/** GET /rider/config: features.livePickupEta = the zone's DispatchDocument.livePickupEta.on (contract.json#livePickupEta.riderConfig). */
export async function withLivePickupEtaFeature(ex: Executor, document: Record<string, unknown>, zoneId: string): Promise<Record<string, unknown>> {
  const on = (await livePickupEtaSettings(ex, zoneId)).on;
  const features = typeof document["features"] === "object" && document["features"] !== null && !Array.isArray(document["features"]) ? (document["features"] as Record<string, unknown>) : {};
  return { ...document, features: { ...features, livePickupEta: on } };
}

/**
 * v0.18.205 (contract.json#guestBooking.flag): features.guestBooking is the zone's DispatchDocument.guestBooking.on, else
 * configDefaults.guestBooking.on (true, owner). It only shows the Guest pill; POST /trips takes a valid name either way.
 */
export async function withGuestBookingFeature(ex: Executor, document: Record<string, unknown>, zoneId: string): Promise<Record<string, unknown>> {
  const fallback = (contract as unknown as { configDefaults: { guestBooking: { on: boolean } } }).configDefaults.guestBooking.on;
  const live = await liveDocument<{ guestBooking?: { on?: unknown } }>(ex, "dispatch", zoneId);
  const own = live?.document.guestBooking;
  const on = typeof own?.on === "boolean" ? own.on : fallback;
  const features = typeof document["features"] === "object" && document["features"] !== null && !Array.isArray(document["features"]) ? (document["features"] as Record<string, unknown>) : {};
  return { ...document, features: { ...features, guestBooking: on } };
}
