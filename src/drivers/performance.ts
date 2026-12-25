import { sql } from "kysely";
import { contract } from "../contract/contract.js";
import type { Executor } from "../db/db.js";

/**
 * Contract v0.18.4 §29 (contract.json#driverHome.performance, owner G3-D2 "Real numbers"): the driver's acceptance %,
 * cancellation % and rating over the last windowDays days. The same counts are the dispatch score inputs (§3.6 factors
 * acceptance and cancel); a number below its minimum is null for the apps, dispatch uses any data it has.
 */
type Rules = { windowDays: number; minOffers: number; minTrips: number; minRatings: number };
export const PERFORMANCE = (contract as unknown as { driverHome: { performance: Rules } }).driverHome.performance;

export type DriverPerformance = {
  windowDays: number;
  from: string;
  offersAnswerable: number;
  offersAccepted: number;
  /** v0.18.290 (W1-15): every ride he confirmed in the window, the base of cancellationPct. */
  ridesConfirmed?: number;
  tripsCancelled: number;
  ratingCount: number;
  acceptancePct: number | null;
  cancellationPct: number | null;
  rating: number | null;
};

export type PerformanceCounts = { answerable: number; accepted: number; confirmed: number; cancelled: number };

/**
 * v0.18.290 (W1-15): the one place that counts, for the driver, the admin and dispatch; three grouped reads for all
 * `driverIds`. `confirmed` = every ride he confirmed in the window, however he got it: every kind of offer he took, plus the
 * booked rides he took from the list (no offer): his by accepted_at, or given back before the pickup (driver_cancels; the
 * trip itself forgets him then). A booked ride an admin or the rider took from him leaves no record and is not counted.
 */
export async function performanceCounts(ex: Executor, driverIds: readonly string[], now: Date): Promise<{ since: Date; of: (driverId: string) => PerformanceCounts }> {
  const since = new Date(now.getTime() - PERFORMANCE.windowDays * 24 * 3600_000);
  if (driverIds.length === 0) return { since, of: () => ({ answerable: 0, accepted: 0, confirmed: 0, cancelled: 0 }) };
  const direct = sql`kind IN ('exclusive', 'assigned')`;
  const offers = await ex
    .selectFrom("offers")
    .select([
      "driver_id",
      sql<string>`count(*) FILTER (WHERE status = 'claimed')`.as("confirmed"),
      sql<string>`count(*) FILTER (WHERE ${direct} AND status = 'claimed')`.as("took"),
      sql<string>`count(*) FILTER (WHERE ${direct} AND (status = 'claimed' OR (status IN ('declined', 'expired') AND NOT driver_on_trip)))`.as("all"),
    ])
    .where("driver_id", "in", driverIds)
    // The ends that count, named so the index offers_driver (driver, status, sent_at) is read and not the whole table.
    .where("status", "in", ["claimed", "declined", "expired"])
    .where("sent_at", ">", since)
    .where("sent_at", "<=", now)
    .groupBy("driver_id")
    .execute();
  const ids = sql.join([...driverIds]);
  const cancels = await sql<{ driver_id: string; n: string; given_back: string }>`
    SELECT c.driver_id, count(*) AS n,
           count(*) FILTER (WHERE t.kind = 'scheduled' AND c.from_status IN ('accepted', 'driver_to_pickup', 'arrived') AND took.yes IS NULL) AS given_back
      FROM driver_cancels c JOIN trips t ON t.trip_id = c.trip_id
      LEFT JOIN LATERAL (SELECT true AS yes FROM offers o WHERE t.kind = 'scheduled' AND o.trip_id = t.trip_id AND o.status = 'claimed' AND o.driver_id = c.driver_id LIMIT 1) took ON true
     WHERE c.driver_id IN (${ids}) AND c.at > ${since} AND c.at <= ${now} GROUP BY c.driver_id`.execute(ex);
  // greatest(...) is the index trips_driver_last (0091): a ride accepted in the window was also written in it.
  const booked = await sql<{ driver_id: string; n: string }>`
    SELECT t.driver_id, count(*) AS n FROM trips t
     WHERE t.driver_id IN (${ids}) AND greatest(t.arrived_at, t.boarded_at, t.ended_at, t.updated_at) > ${since}
       AND t.kind = 'scheduled' AND t.accepted_at > ${since} AND t.accepted_at <= ${now} 
       AND NOT EXISTS (SELECT 1 FROM offers o WHERE o.trip_id = t.trip_id AND o.status = 'claimed' AND o.driver_id = t.driver_id)
     GROUP BY t.driver_id`.execute(ex);
  const offerOf = new Map(offers.map((o) => [o.driver_id, o]));
  const cancelOf = new Map(cancels.rows.map((c) => [c.driver_id, c]));
  const bookedOf = new Map(booked.rows.map((b) => [b.driver_id, Number(b.n)]));
  return {
    since,
    of: (id) => {
      const o = offerOf.get(id);
      const c = cancelOf.get(id);
      return { answerable: Number(o?.all ?? 0), accepted: Number(o?.took ?? 0), confirmed: Number(o?.confirmed ?? 0) + (bookedOf.get(id) ?? 0) + Number(c?.given_back ?? 0), cancelled: Number(c?.n ?? 0) };
    },
  };
}

export async function driverPerformance(ex: Executor, driverId: string, now: Date): Promise<DriverPerformance> {
  const { since, of } = await performanceCounts(ex, [driverId], now);
  const driver = await ex.selectFrom("drivers").select(["rating_sum", "rating_count"]).where("driver_id", "=", driverId).executeTakeFirst();
  return performanceFromCounts(since, of(driverId), Number(driver?.rating_sum ?? 0), Number(driver?.rating_count ?? 0));
}

/** The numbers from counts already read (also the batched admin dispatch facts and the dispatch round). */
export function performanceFromCounts(since: Date, { answerable, accepted, confirmed, cancelled }: PerformanceCounts, ratingSum: number, ratingCount: number): DriverPerformance {
  return {
    windowDays: PERFORMANCE.windowDays,
    from: since.toISOString(),
    offersAnswerable: answerable,
    offersAccepted: accepted,
    ridesConfirmed: confirmed,
    tripsCancelled: cancelled,
    ratingCount,
    acceptancePct: answerable >= PERFORMANCE.minOffers ? Math.round((accepted / answerable) * 100) : null,
    cancellationPct: confirmed >= PERFORMANCE.minTrips ? Math.round(Math.min(100, (cancelled / confirmed) * 100)) : null,
    rating: ratingCount >= PERFORMANCE.minRatings && ratingCount > 0 ? Math.round((ratingSum / ratingCount) * 100) / 100 : null,
  };
}

/**
 * The §3.6 score inputs from the same counts: dispatch uses the real value as soon as there is any data (the minimums
 * only decide what the apps show); with no data at all the engine uses its default (4.7, 85 %, 5 %).
 */
export function scoreInputs(p: DriverPerformance): { rating?: number; acceptancePct?: number; cancelPct?: number } {
  const confirmed = p.ridesConfirmed ?? p.offersAccepted;
  return {
    ...(p.rating !== null ? { rating: p.rating } : {}),
    ...(p.offersAnswerable > 0 ? { acceptancePct: (p.offersAccepted / p.offersAnswerable) * 100 } : {}),
    ...(confirmed > 0 ? { cancelPct: Math.min(100, (p.tripsCancelled / confirmed) * 100) } : {}),
  };
}
