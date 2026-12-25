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

/** A cancel from these gives the ride back; later the rider is on board and the ride stays his. */
const BEFORE_PICKUP = new Set(["accepted", "driver_to_pickup", "arrived"]);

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
  const ids = [...new Set(driverIds)];
  // Per driver on driver_cancels_driver (OFFSET 0 keeps it so): his own rows of the window, never the whole table.
  const cancels = await sql<{ driver_id: string; trip_id: string; from_status: string; at: Date }>`
    SELECT d.driver_id, c.trip_id, c.from_status, c.at FROM unnest(${ids}::text[]) AS d(driver_id)
     CROSS JOIN LATERAL (SELECT trip_id, from_status, at FROM driver_cancels WHERE driver_id = d.driver_id AND at > ${since} AND at <= ${now} OFFSET 0) c`.execute(ex);
  const before = cancels.rows.filter((c) => BEFORE_PICKUP.has(c.from_status));
  // Each time he confirmed a booked ride from the list (no offer), once: the rides that are his (small index
  // trips_driver_booked, 0248), and those he gave back before the pickup. A given-back ride does not count here when he took
  // it as an offer before (counted there), nor when the trip is still his from before the cancel (it is in the first part).
  // accept_pickup_meters is written whenever a driver takes an offer: null = this driver took it from the list, no look-up.
  const listed = await sql<{ driver_id: string; n: string }>`
    SELECT driver_id, count(*) AS n FROM (
      SELECT t.driver_id FROM trips t
        LEFT JOIN LATERAL (SELECT true AS yes FROM offers o WHERE t.accept_pickup_meters IS NOT NULL AND o.trip_id = t.trip_id AND o.status = 'claimed' AND o.driver_id = t.driver_id LIMIT 1) offered ON true
       WHERE t.driver_id = ANY(${ids}::text[]) AND t.kind = 'scheduled' AND t.accepted_at > ${since} AND t.accepted_at <= ${now} AND offered.yes IS NULL
      UNION ALL
      SELECT c.driver_id FROM unnest(${before.map((c) => c.trip_id)}::text[], ${before.map((c) => c.driver_id)}::text[], ${before.map((c) => c.at.toISOString())}::timestamptz[]) AS c(trip_id, driver_id, at)
        JOIN trips t ON t.trip_id = c.trip_id
       WHERE t.kind = 'scheduled' AND (t.driver_id = c.driver_id AND t.accepted_at <= c.at) IS NOT TRUE
         AND NOT EXISTS (SELECT 1 FROM offers o WHERE o.trip_id = c.trip_id AND o.status = 'claimed' AND o.driver_id = c.driver_id AND o.sent_at <= c.at)) l
     GROUP BY driver_id`.execute(ex);
  const offerOf = new Map(offers.map((o) => [o.driver_id, o]));
  const listedOf = new Map(listed.rows.map((l) => [l.driver_id, Number(l.n)]));
  const cancelOf = new Map<string, number>();
  for (const c of cancels.rows) cancelOf.set(c.driver_id, (cancelOf.get(c.driver_id) ?? 0) + 1);
  return {
    since,
    of: (id) => {
      const o = offerOf.get(id);
      return { answerable: Number(o?.all ?? 0), accepted: Number(o?.took ?? 0), confirmed: Number(o?.confirmed ?? 0) + (listedOf.get(id) ?? 0), cancelled: cancelOf.get(id) ?? 0 };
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
