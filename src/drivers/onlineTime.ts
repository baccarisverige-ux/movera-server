import { type RawBuilder, sql } from "kysely";
import type { Executor, Trx } from "../db/db.js";

/**
 * contract.json#driverOnlineTime (0.18.309): how long a driver was online, for GET /driver/earnings.
 * - Time counts between two GOOD places (LOC-5: never a wide position) while he is online or on_trip, by the server's
 *   clock, when they were heard at most GAP_MS apart. The first good place after he went online adds 0.
 * - The running quarter hour is added up in his driver_locations row, in the statement that writes every position anyway
 *   (Rule 33: no write of its own). Only a finished quarter hour is a row: at most four per hour and driver online. Same
 *   transaction as the position, so a crash or a retry neither loses nor doubles one; the GPS lock per driver
 *   (service.ts locationFacts) makes the row it reads the one it changes.
 */
export const ONLINE_TIME_MIGRATION = "0247_driver_online_time.sql";
const QUARTER_MS = 15 * 60_000;
const GAP_MS = 120_000;

export type OnlineFacts = { online_status: string; online_since: Date | null };
/** His row before this position (service.ts `prev`). */
export type OnlinePrev = { quarter: Date | null; ms: number | null; at: Date | null };

const quarterOf = (now: Date) => new Date(Math.floor(now.getTime() / QUARTER_MS) * QUARTER_MS);
const counts = (facts: OnlineFacts) => facts.online_since !== null && (facts.online_status === "online" || facts.online_status === "on_trip");

/** A driver's first row: nothing to add yet. */
export const onlineValues = (facts: OnlineFacts, good: boolean, now: Date) =>
  good && counts(facts) ? { online_quarter: quarterOf(now), online_ms: 0, online_counted_at: now } : { online_quarter: null, online_ms: 0, online_counted_at: null };

/** What a position changes in the running count; `place`: its good place is the car's place now. */
export function onlineSet(facts: OnlineFacts, place: RawBuilder<boolean>, now: Date) {
  if (!counts(facts)) return {};
  const quarter = quarterOf(now);
  const heard = sql`driver_locations.online_counted_at`;
  // Only the part inside this quarter hour; the part before it goes with the finished one (closeQuarter).
  const gap = sql`CASE WHEN ${heard} >= ${facts.online_since}::timestamptz AND ${heard} < ${now}::timestamptz AND ${heard} >= ${new Date(now.getTime() - GAP_MS)}::timestamptz
    THEN round(extract(epoch FROM ${now}::timestamptz - greatest(${heard}, ${quarter}::timestamptz)) * 1000)::int ELSE 0 END`;
  return {
    online_quarter: sql<Date | null>`CASE WHEN ${place} THEN greatest(driver_locations.online_quarter, ${quarter}::timestamptz) ELSE driver_locations.online_quarter END`,
    online_ms: sql<number>`CASE WHEN ${place} THEN (CASE WHEN driver_locations.online_quarter >= ${quarter}::timestamptz THEN driver_locations.online_ms ELSE 0 END) + ${gap} ELSE driver_locations.online_ms END`,
    online_counted_at: sql<Date | null>`CASE WHEN ${place} THEN ${now}::timestamptz ELSE driver_locations.online_counted_at END`,
  };
}

/** The position began a new quarter hour: the finished one becomes its row (once: a second write of it changes nothing). */
export async function closeQuarter(trx: Trx, driverId: string, facts: OnlineFacts, prev: OnlinePrev, quarterNow: Date | null, now: Date): Promise<void> {
  if (prev.quarter === null || quarterNow === null || prev.quarter >= quarterNow) return;
  const joined = counts(facts) && prev.at !== null && prev.at >= facts.online_since! && now.getTime() - prev.at.getTime() <= GAP_MS;
  const ms = (prev.ms ?? 0) + (joined ? Math.max(0, quarterNow.getTime() - prev.at!.getTime()) : 0);
  if (ms === 0) return;
  await sql`INSERT INTO driver_online_quarters (driver_id, quarter, online_ms) VALUES (${driverId}, ${prev.quarter}, ${ms})
    ON CONFLICT (driver_id, quarter) DO UPDATE SET online_ms = greatest(driver_online_quarters.online_ms, excluded.online_ms)`.execute(trx);
}

/**
 * EarningsReport.onlineSeconds of [from, to): whole quarter hours only (never too high), the running one when the asked
 * time reaches now. Undefined when it began before the counting (the moment the migration ran).
 */
export async function onlineSeconds(ex: Executor, driverId: string, from: Date, to: Date, now: Date): Promise<number | undefined> {
  const row = (await sql<{ ms: string; known: boolean }>`
    WITH q AS (
      SELECT quarter, online_ms FROM driver_online_quarters WHERE driver_id = ${driverId} AND quarter >= ${from} AND quarter < ${to}
      UNION ALL
      SELECT online_quarter, online_ms FROM driver_locations WHERE driver_id = ${driverId} AND online_quarter >= ${from} AND online_quarter < ${to})
    SELECT coalesce(sum(online_ms) FILTER (WHERE ${to >= now} OR quarter + interval '15 minutes' <= ${to}), 0) AS ms,
           coalesce((SELECT applied_at <= ${from} FROM schema_migrations WHERE name = ${ONLINE_TIME_MIGRATION}), false) AS known
      FROM q`.execute(ex)).rows[0]!;
  return row.known ? Math.floor(Number(row.ms) / 1000) : undefined;
}
