import { sql } from "kysely";
import type { Executor, Trx } from "../db/db.js";
import { liveDocument } from "../config/service.js";
import { contract } from "../contract/contract.js";
import { lockTrip, type TripRow } from "../db/tripLog.js";
import { FeedQueue, offerView } from "../dispatch/runtime/offers.js";
import { OPEN_STATUSES, ROUND } from "../dispatch/runtime/shared.js";
import { newId } from "../ids.js";
import { scheduleTimer } from "../jobs/timers.js";

/**
 * v0.18.43 §64 fix job 10 (contract.json#blockedPairs; owner G16 Q16-4, G15 2026-11-05 "Never told", "No, only Support").
 * A blocked pair (rider + driver) is never matched again. Nothing here is ever shown to the rider or the driver.
 * Rule 33: the pair lives only in blocked_pairs (partial unique index); every server copy reads the same rows.
 */
export type PairBy = "admin" | "rider" | "driver";
export type DontMatchAgain = { on: boolean; atStars: number };
type PairRow = { pair_id: string; rider_id: string; driver_id: string; blocked_by: PairBy; reason: string | null; trip_id: string | null; admin_id: string | null; at: Date };

const BP = contract as unknown as { configDefaults: { dontMatchAgain: DontMatchAgain }; blockedPairs: { settings: { ranges: { atStars: [number, number] } } } };
export const DONT_MATCH_DEFAULT = BP.configDefaults.dontMatchAgain;
const STARS = BP.blockedPairs.settings.ranges.atStars;

/** A stored CountryRules.dontMatchAgain (or nothing) with the defaults; a bad value reads as the default. */
export function dontMatchOf(raw: unknown): DontMatchAgain {
  const v = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const stars = v["atStars"];
  return {
    on: typeof v["on"] === "boolean" ? v["on"] : DONT_MATCH_DEFAULT.on,
    atStars: typeof stars === "number" && Number.isInteger(stars) && stars >= STARS[0] && stars <= STARS[1] ? stars : DONT_MATCH_DEFAULT.atStars,
  };
}

/** The zone's CountryRules.dontMatchAgain (its own, else its country's Standard), with defaults. */
export async function dontMatchSettings(ex: Executor, zoneId: string): Promise<DontMatchAgain> {
  const rules = await liveDocument<{ dontMatchAgain?: unknown }>(ex, "country_rules", zoneId);
  return dontMatchOf(rules?.document.dontMatchAgain);
}

/** Of `driverIds`, those blocked with this rider (one query for the whole round). */
export async function blockedDriversFor(ex: Executor, riderId: string, driverIds: string[]): Promise<Set<string>> {
  if (driverIds.length === 0) return new Set();
  const rows = await ex.selectFrom("blocked_pairs").select("driver_id").where("rider_id", "=", riderId).where("driver_id", "in", driverIds).where("removed_at", "is", null).execute();
  return new Set(rows.map((r) => r.driver_id));
}

export function pairView(r: PairRow) {
  return {
    pairId: r.pair_id, riderId: r.rider_id, driverId: r.driver_id, by: r.blocked_by,
    ...(r.reason ? { reason: r.reason } : {}), ...(r.trip_id ? { tripId: r.trip_id } : {}),
    at: r.at.toISOString(), ...(r.admin_id ? { adminId: r.admin_id } : {}),
  };
}

/** The rider's rides in the search, locked in id order (the ride's lock comes before the driver's, as in every accept). */
async function lockSearchingRides(trx: Trx, riderId: string): Promise<TripRow[]> {
  const rides = await trx.selectFrom("trips").select("trip_id").where("rider_id", "=", riderId).where("status", "in", [...OPEN_STATUSES]).orderBy("trip_id").execute();
  const locked: TripRow[] = [];
  for (const { trip_id } of rides) locked.push(await lockTrip(trx, trip_id));
  return locked;
}

/**
 * v0.18.357 (contract.json#blockedPairs.dispatch): takes back the driver's open offers of these rides that an automatic
 * way sent (offers.source "system"), as a rider cancel does: withdrawn, never a missed offer, no word why. An offer
 * staff sent (source "admin") stays (owner 2026-11-06 "Leave as now").
 */
async function takeBackOpenOffers(trx: Trx, rides: TripRow[], driverId: string, now: Date): Promise<void> {
  const queue = new FeedQueue();
  for (const trip of rides) {
    const offers = await trx.selectFrom("offers").selectAll().where("trip_id", "=", trip.trip_id).where("driver_id", "=", driverId).where("status", "=", "open").where("source", "=", "system").orderBy("offer_id").forUpdate().execute();
    if (offers.length === 0) continue;
    for (const offer of offers) {
      const closed = { ...offer, status: "withdrawn" as const, version: offer.version + 1 };
      await trx.updateTable("offers").set({ status: closed.status, version: closed.version, answered_at: now }).where("offer_id", "=", offer.offer_id).execute();
      queue.push(driverId, "offer_withdrawn", offerView(closed, trip));
    }
    // Nobody else holds an offer of this ride: the next round is due at once, without him.
    const left = await trx.selectFrom("offers").select("offer_id").where("trip_id", "=", trip.trip_id).where("status", "=", "open").executeTakeFirst();
    if (!left && trip.status === "offered") await scheduleTimer(trx, { kind: ROUND, refId: trip.trip_id, dueAt: now, payload: {} });
  }
  await queue.flush(trx, now);
}

/**
 * Writes the pair, or returns the active one (two copies at once → one row, ON CONFLICT DO NOTHING), and takes back what
 * is open between the two. The order matters: her searching rides are locked first, then the driver's row (the feed), and
 * the pair, whose foreign key holds that row too, is written last; an accept holds the ride and waits for the driver. A
 * round or an accept under way is so waited for: what it wrote is seen here, and what comes after it sees the pair.
 */
export async function blockPair(trx: Trx, input: { riderId: string; driverId: string; by: PairBy; reason?: string | null; tripId?: string | null; adminId?: string | null }, now: Date) {
  await takeBackOpenOffers(trx, await lockSearchingRides(trx, input.riderId), input.driverId, now);
  await trx.insertInto("blocked_pairs").values({
    pair_id: newId("bpr", now.getTime()), rider_id: input.riderId, driver_id: input.driverId, blocked_by: input.by,
    reason: input.reason ?? null, trip_id: input.tripId ?? null, admin_id: input.adminId ?? null, at: now,
  }).onConflict((c) => c.columns(["rider_id", "driver_id"]).where("removed_at", "is", null).doNothing()).execute();
  const row = await trx.selectFrom("blocked_pairs").selectAll().where("rider_id", "=", input.riderId).where("driver_id", "=", input.driverId).where("removed_at", "is", null).executeTakeFirstOrThrow();
  return pairView(row);
}

/** Support's undo (the only undo). Returns the removed pair, or null when there is no active pair with that id. */
export async function removePair(trx: Trx, pairId: string, adminId: string, now: Date) {
  const row = await trx.updateTable("blocked_pairs").set({ removed_at: now, removed_by: adminId }).where("pair_id", "=", pairId).where("removed_at", "is", null).returningAll().executeTakeFirst();
  return row ? pairView(row) : null;
}

/**
 * The newest 200 active pairs of a rider or driver, of the admin's `zones` ("all": every zone). The zone rule is part of
 * the question, before the limit: a pair belongs to its trip's zone when that trip is there, else to the driver's zones
 * (the same rule as pairCovered in routes.ts).
 */
export async function listPairs(ex: Executor, filter: { riderId?: string | undefined; driverId?: string | undefined }, zones: readonly string[] | "all") {
  let q = ex.selectFrom("blocked_pairs").selectAll().where("removed_at", "is", null);
  if (filter.riderId) q = q.where("rider_id", "=", filter.riderId);
  if (filter.driverId) q = q.where("driver_id", "=", filter.driverId);
  if (zones !== "all") {
    const mine = sql`${sql.val([...zones])}::text[]`;
    // One look-up by primary key per pair; trips.zone_id is never null, so null here means "no such trip".
    q = q.where(sql<boolean>`COALESCE(
      (SELECT t.zone_id = ANY(${mine}) FROM trips t WHERE t.trip_id = blocked_pairs.trip_id),
      (SELECT d.zone_ids && ${mine} FROM drivers d WHERE d.driver_id = blocked_pairs.driver_id),
      false)`);
  }
  const rows = await q.orderBy("at", "desc").orderBy("pair_id", "desc").limit(200).execute();
  return { items: rows.map(pairView) };
}
