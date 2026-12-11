import { sql } from "kysely";
import type { Principal } from "../auth/guard.js";
import { adminCoversZone } from "../auth/guard.js";
import type { Executor } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { creditSetting } from "./moveraCredit.js";
import { PAIRS } from "./moveraCreditCap.js";

/**
 * v0.18.209 owner D6 (contract.json#moveraCredit.pairs.report): GET /admin/finance/credit-pairs — every rider-driver pair
 * with at least `threshold` completed trips together in ONE payout week of the period, most trips first. Account ids,
 * counts and Money only: no name, phone or position. All completed trips of the pair count, with or without a credit
 * (creditTrips and credit say how much Movera paid). The report only shows: it never blocks a trip or a credit.
 */

const WEEK_MS = 7 * 24 * 3600 * 1000;
const MAX_WEEKS = 26;
const DEFAULT_WEEKS = 4;

export type CreditPairRow = { riderId: string; driverId: string; trips: number; creditTrips: number; credit: { amountMinor: number; currency: string }; weeksOver: number; firstAt: string; lastAt: string };
export type CreditPairPage = { country: string; from: string; to: string; threshold: number; items: CreditPairRow[]; nextCursor?: string };
export type CreditPairQuery = { country: string; from?: string | undefined; to?: string | undefined; minTrips?: number | undefined; cursor?: string | undefined; limit: number };

const invalidPeriod = (message: string) => badRequest(message, "invalid_period");

function readOffset(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const n = Number(Buffer.from(cursor, "base64url").toString("utf8"));
  if (!Number.isSafeInteger(n) || n < 0) throw badRequest("The cursor is not valid.", "invalid_cursor");
  return n;
}

/** The period: `from` / `to` as given (at most 26 weeks, from before to), else the current payout week and the 3 before it. */
async function periodOf(ex: Executor, query: CreditPairQuery, timeZone: string, now: Date): Promise<{ from: Date; to: Date }> {
  const parse = (text: string | undefined, name: string): Date | undefined => {
    if (text === undefined) return undefined;
    const at = new Date(text);
    if (Number.isNaN(at.getTime())) throw invalidPeriod(`${name} is not a date and time.`);
    return at;
  };
  const to = parse(query.to, "to") ?? now;
  let from = parse(query.from, "from");
  if (from === undefined) {
    const week = await sql<{ start: Date }>`SELECT (date_trunc('week', ${to}::timestamptz AT TIME ZONE ${timeZone}) AT TIME ZONE ${timeZone}) AS start`.execute(ex);
    from = new Date(week.rows[0]!.start.getTime() - (DEFAULT_WEEKS - 1) * WEEK_MS);
  }
  if (from.getTime() >= to.getTime()) throw invalidPeriod("from must be before to.");
  if (to.getTime() - from.getTime() > MAX_WEEKS * WEEK_MS) throw invalidPeriod(`The period is at most ${MAX_WEEKS} weeks.`);
  return { from, to };
}

export async function creditPairs(ex: Executor, who: Principal, query: CreditPairQuery, now: Date): Promise<CreditPairPage> {
  const zones = await ex.selectFrom("zones").select(["zone_id", "currency", "time_zone"]).where("country", "=", query.country).orderBy("zone_id").execute();
  if (zones.length === 0) throw badRequest("No zone is in that country.", "unknown_country");
  const own = zones.filter((z) => adminCoversZone(who, z.zone_id));
  if (own.length === 0) throw new ApiError("forbidden", "This country is outside your scope.", { reason: "zone_out_of_scope" });
  const threshold = query.minTrips ?? (await creditSetting(ex, query.country)).pairTripsPerWeek;
  if (!Number.isInteger(threshold) || threshold < PAIRS.min || threshold > PAIRS.max) throw badRequest(`minTrips is between ${PAIRS.min} and ${PAIRS.max}.`, "invalid_body");
  const { from, to } = await periodOf(ex, query, zones[0]!.time_zone, now);
  const offset = readOffset(query.cursor);
  const zoneIds = own.map((z) => z.zone_id);
  // The payout week of a trip: Monday 00:00 local time of the driver's first zone, else the trip zone's (weeklyCap.week).
  const rows = await sql<{ rider_id: string; driver_id: string; weeks_over: string; trips: string; credit_trips: string; credit: string; first_at: Date; last_at: Date }>`
    WITH t AS (
      SELECT tr.trip_id, tr.rider_id, tr.driver_id, tr.ended_at,
             date_trunc('week', tr.ended_at AT TIME ZONE coalesce(dz.time_zone, z.time_zone)) AS wk
        FROM trips tr
        JOIN zones z ON z.zone_id = tr.zone_id
        JOIN drivers d ON d.driver_id = tr.driver_id
        LEFT JOIN zones dz ON dz.zone_id = d.zone_ids[1]
       WHERE tr.zone_id = ANY(${zoneIds}::text[]) AND tr.ended_at >= ${from} AND tr.ended_at < ${to}
         AND (tr.status = 'completed' OR tr.payment_status IN ('captured', 'partially_refunded', 'refunded'))),
    w AS (SELECT rider_id, driver_id, wk, count(*) AS n FROM t GROUP BY rider_id, driver_id, wk),
    p AS (SELECT rider_id, driver_id, count(*) AS weeks_over FROM w WHERE n >= ${threshold} GROUP BY rider_id, driver_id),
    c AS (SELECT trip_id, sum(amount_minor) AS credit, bool_or(amount_minor > 0) AS has
            FROM earnings_entries WHERE kind = 'movera_credit' AND trip_id IN (SELECT trip_id FROM t) GROUP BY trip_id)
    SELECT p.rider_id, p.driver_id, p.weeks_over, count(*) AS trips, count(*) FILTER (WHERE c.has) AS credit_trips,
           coalesce(sum(c.credit), 0) AS credit, min(t.ended_at) AS first_at, max(t.ended_at) AS last_at
      FROM p JOIN t USING (rider_id, driver_id) LEFT JOIN c USING (trip_id)
     GROUP BY p.rider_id, p.driver_id, p.weeks_over
     ORDER BY count(*) DESC, p.rider_id, p.driver_id
     LIMIT ${query.limit + 1} OFFSET ${offset}`.execute(ex);
  const currency = zones[0]!.currency;
  const items = rows.rows.slice(0, query.limit).map((r) => ({
    riderId: r.rider_id, driverId: r.driver_id, trips: Number(r.trips), creditTrips: Number(r.credit_trips), credit: { amountMinor: Number(r.credit), currency },
    weeksOver: Number(r.weeks_over), firstAt: r.first_at.toISOString(), lastAt: r.last_at.toISOString(),
  }));
  return { country: query.country, from: from.toISOString(), to: to.toISOString(), threshold, items, ...(rows.rows.length > query.limit ? { nextCursor: Buffer.from(String(offset + query.limit)).toString("base64url") } : {}) };
}
