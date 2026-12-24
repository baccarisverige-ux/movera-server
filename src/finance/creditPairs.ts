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
 *
 * v0.18.261 (contract.json#moveraCredit.pairsSamePerson, L-CREDIT-FAKE-RIDE, F's advice): each row also carries walletPaid
 * (the whole wallet part of the pair's trips in the period), walletTrips and samePerson (the same sign the promotions refuse
 * a discount on, promotions/fraud.ts sharedIdentity, in the same order; read in this one query, never per pair). samePerson=true lists every pair with a wallet-paid trip and a sign
 * other than none, whatever the threshold, so ONE such ride is seen; the admin raises its own alert from it. No switch.
 */

const WEEK_MS = 7 * 24 * 3600 * 1000;
const MAX_WEEKS = 26;
const DEFAULT_WEEKS = 4;

export type SamePerson = "same_phone" | "same_account" | "same_device" | "none";
export type CreditPairRow = { riderId: string; driverId: string; trips: number; creditTrips: number; credit: { amountMinor: number; currency: string }; weeksOver: number; firstAt: string; lastAt: string; walletPaid: { amountMinor: number; currency: string }; walletTrips: number; samePerson: SamePerson };
export type CreditPairPage = { country: string; from: string; to: string; threshold: number; items: CreditPairRow[]; nextCursor?: string };
export type CreditPairQuery = { country: string; from?: string | undefined; to?: string | undefined; minTrips?: number | undefined; cursor?: string | undefined; limit: number; samePerson?: boolean | undefined };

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
  const same = query.samePerson === true;
  // samePerson=true: every pair with a wallet-paid trip and a sign, whatever the threshold (weeks_over may then be 0); the
  // sign is read in this query and the page is cut in SQL after it.
  const pairsOf = same
    ? sql`SELECT t.rider_id, t.driver_id, (SELECT count(*) FROM w WHERE w.rider_id = t.rider_id AND w.driver_id = t.driver_id AND w.n >= ${threshold}) AS weeks_over
            FROM t GROUP BY t.rider_id, t.driver_id HAVING bool_or(t.wallet > 0)`
    : sql`SELECT rider_id, driver_id, count(*) AS weeks_over FROM w WHERE n >= ${threshold} GROUP BY rider_id, driver_id`;
  // The payout week of a trip: Monday 00:00 local time of the driver's first zone, else the trip zone's (weeklyCap.week).
  const rows = await sql<{ rider_id: string; driver_id: string; weeks_over: string; trips: string; credit_trips: string; credit: string; first_at: Date; last_at: Date; wallet_paid: string; wallet_trips: string; same_person: SamePerson }>`
    WITH t AS (
      SELECT tr.trip_id, tr.rider_id, tr.driver_id, tr.ended_at, tr.wallet_applied_minor AS wallet,
             date_trunc('week', tr.ended_at AT TIME ZONE coalesce(dz.time_zone, z.time_zone)) AS wk
        FROM trips tr
        JOIN zones z ON z.zone_id = tr.zone_id
        JOIN drivers d ON d.driver_id = tr.driver_id
        LEFT JOIN zones dz ON dz.zone_id = d.zone_ids[1]
       WHERE tr.zone_id = ANY(${zoneIds}::text[]) AND tr.ended_at >= ${from} AND tr.ended_at < ${to}
         AND (tr.status = 'completed' OR tr.payment_status IN ('captured', 'partially_refunded', 'refunded'))),
    w AS (SELECT rider_id, driver_id, wk, count(*) AS n FROM t GROUP BY rider_id, driver_id, wk),
    p AS (${pairsOf}),
    s AS (SELECT p.rider_id, p.driver_id, p.weeks_over,
            CASE WHEN r.phone = d.phone THEN 'same_phone'
                 WHEN EXISTS (SELECT 1 FROM auth_provider_links lr JOIN auth_provider_links ld ON ld.provider = lr.provider AND ld.provider_subject = lr.provider_subject
                               WHERE lr.actor = 'rider' AND lr.subject_id = p.rider_id AND ld.actor = 'driver' AND ld.subject_id = p.driver_id)
                   OR (r.email IS NOT NULL AND lower(r.email) = lower(d.email)) THEN 'same_account'
                 WHEN EXISTS (SELECT 1 FROM biometric_devices br JOIN biometric_devices bd ON bd.device_id = br.device_id
                               WHERE br.actor = 'rider' AND br.subject_id = p.rider_id AND bd.actor = 'driver' AND bd.subject_id = p.driver_id) THEN 'same_device'
                 ELSE 'none' END AS same_person
            FROM p JOIN riders r ON r.rider_id = p.rider_id JOIN drivers d ON d.driver_id = p.driver_id),
    c AS (SELECT trip_id, sum(amount_minor) AS credit, bool_or(amount_minor > 0) AS has
            FROM earnings_entries WHERE kind = 'movera_credit' AND trip_id IN (SELECT trip_id FROM t) GROUP BY trip_id)
    SELECT s.rider_id, s.driver_id, s.weeks_over, s.same_person, count(*) AS trips, count(*) FILTER (WHERE c.has) AS credit_trips,
           coalesce(sum(c.credit), 0) AS credit, min(t.ended_at) AS first_at, max(t.ended_at) AS last_at,
           coalesce(sum(t.wallet), 0) AS wallet_paid, count(*) FILTER (WHERE t.wallet > 0) AS wallet_trips
      FROM s JOIN t USING (rider_id, driver_id) LEFT JOIN c USING (trip_id)
     WHERE ${same ? sql`s.same_person <> 'none'` : sql`true`}
     GROUP BY s.rider_id, s.driver_id, s.weeks_over, s.same_person
     ORDER BY count(*) DESC, s.rider_id, s.driver_id
     LIMIT ${query.limit + 1} OFFSET ${offset}`.execute(ex);
  const currency = zones[0]!.currency;
  const items = rows.rows.slice(0, query.limit).map((r) => ({
    riderId: r.rider_id, driverId: r.driver_id, trips: Number(r.trips), creditTrips: Number(r.credit_trips), credit: { amountMinor: Number(r.credit), currency },
    weeksOver: Number(r.weeks_over), firstAt: r.first_at.toISOString(), lastAt: r.last_at.toISOString(),
    walletPaid: { amountMinor: Number(r.wallet_paid), currency }, walletTrips: Number(r.wallet_trips), samePerson: r.same_person,
  }));
  const more = rows.rows.length > query.limit;
  return { country: query.country, from: from.toISOString(), to: to.toISOString(), threshold, items, ...(more ? { nextCursor: Buffer.from(String(offset + query.limit)).toString("base64url") } : {}) };
}
