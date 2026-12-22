import { sql } from "kysely";
import { contract } from "../contract/contract.js";
import { liveDocument, standardKey } from "../config/service.js";
import type { Executor, Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { newId } from "../ids.js";
import { isCardMethod } from "../payments/cardZone.js";
import { zoneCountry } from "../notifications/noticeLanguage.js";
import { pairTripsOf, weeklyCapOf } from "./moveraCreditCap.js";

/**
 * v0.18.209 (contract.json#moveraCredit; Lane B job 1, Rules plan/LANE-B-JOB1-STEPS-S2.md; owner 2026-12-08 "Movera
 * pays (Recommended)"): a rider discount paid by Movera on a pay-in-car trip. The driver earns on the full fare; the rider
 * pays fare − credit − wallet part in the car; Movera credits the driver one movera_credit entry (+credit) in the same
 * transaction as the paid end. The switch CountryRules.moveraCredit.enabled (country standard, default false everywhere)
 * gates only the credit: OFF = today's behaviour exactly. No discount source exists yet (promotions come later); the only
 * source is a fare line { code: discount, paidBy: movera } (a memo line outside the total).
 */

const DEFAULT = (contract as unknown as { configDefaults: { moveraCredit: { enabled: boolean } } }).configDefaults.moveraCredit;

export type CreditSetting = { enabled: boolean; weeklyCapMinor: number | null; pairTripsPerWeek: number };

/** CountryRules.moveraCredit of a country standard, complete (the switch, the weekly cap and the pairs threshold). */
export async function creditSetting(ex: Executor, country: string): Promise<CreditSetting> {
  const doc = (await liveDocument<{ moveraCredit?: { enabled?: unknown; weeklyCapPerDriver?: unknown; pairTripsPerWeek?: unknown } }>(ex, "country_rules", standardKey(country)))?.document;
  const own = doc?.moveraCredit;
  return { enabled: typeof own?.enabled === "boolean" ? own.enabled : DEFAULT.enabled, weeklyCapMinor: weeklyCapOf(country, own?.weeklyCapPerDriver), pairTripsPerWeek: pairTripsOf(own?.pairTripsPerWeek) };
}

type Line = { code?: string; amount?: { amountMinor?: number | string }; paidBy?: string };

/** CountryRules.moveraCredit.enabled of the trip zone's country standard (a zone's own value is ignored). */
export async function moveraCreditOn(ex: Executor, zoneId: string | null): Promise<boolean> {
  const country = await zoneCountry(ex, zoneId);
  return country ? (await creditSetting(ex, country)).enabled : false;
}

/** The Movera-paid discount of a fare (Σ |amount| of the discount lines paidBy movera), in minor units. */
export function moveraDiscountOf(fareLinesIn: unknown): number {
  // A row read from the database holds an array; a set about to be written may hold its JSON text.
  const fareLines = typeof fareLinesIn === "string" ? (JSON.parse(fareLinesIn) as unknown) : fareLinesIn;
  if (!Array.isArray(fareLines)) return 0;
  let total = 0;
  for (const line of fareLines as Line[]) {
    if (line?.code === "discount" && line.paidBy === "movera") total += Math.abs(Number(line.amount?.amountMinor ?? 0));
  }
  return total;
}

/**
 * contract.json#moveraCredit.rounding: a discount in major units (a decimal string, e.g. "33.335") to minor units of a
 * currency with `exponent` decimals, rounded half-up ONCE (33.335 kr → 3334 öre). Exact decimal arithmetic (no floats).
 */
export function discountMinorOf(major: string, exponent: number): number {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(major.trim());
  if (!m) throw new Error(`not a decimal amount: ${major}`);
  const frac = m[2] ?? "";
  const kept = (frac + "0".repeat(exponent)).slice(0, exponent);
  const next = frac.length > exponent ? Number(frac[exponent]) : 0;
  return Number(m[1]) * 10 ** exponent + Number(kept || "0") + (next >= 5 ? 1 : 0);
}

/**
 * The credit fixed at boarding as it is shown while the ride goes on: a cheaper route after boarding lowers the discount line
 * (promotions/wire.ts routeChangeLines), and the end gives no more than that line. After the end: what was written.
 */
export const creditShown = (row: { movera_credit_minor?: string | number | null; fare_lines: unknown; ended_at: Date | null }): number => {
  const fixed = Number(row.movera_credit_minor ?? 0) || 0;
  return row.ended_at === null ? Math.min(fixed, moveraDiscountOf(row.fare_lines)) : fixed;
};

/**
 * Owner D6 (contract.json#moveraCredit.weeklyCap.apply): the Movera discount lines lowered so they add up to `creditMinor`
 * (the first lines keep their amount; a line left at 0 is dropped), so the rider pays the difference in the car and the
 * receipt's discount line is the credit to the minor unit. Null when nothing changes.
 */
export function lowerMoveraLines(fareLinesIn: unknown, creditMinor: number): Line[] | null {
  const fareLines = typeof fareLinesIn === "string" ? (JSON.parse(fareLinesIn) as unknown) : fareLinesIn;
  if (!Array.isArray(fareLines) || moveraDiscountOf(fareLines) <= creditMinor) return null;
  let left = Math.max(0, creditMinor);
  const out: Line[] = [];
  for (const line of fareLines as Line[]) {
    if (!(line?.code === "discount" && line.paidBy === "movera")) {
      out.push(line);
      continue;
    }
    const part = Math.min(left, Math.abs(Number(line.amount?.amountMinor ?? 0)));
    left -= part;
    if (part > 0) out.push({ ...line, amount: { ...line.amount, amountMinor: -part } });
  }
  return out;
}

/**
 * Owner D6 (contract.json#moveraCredit.weeklyCap.week / counts): the credits already fixed on the driver's other trips that
 * started in the payout week holding `now` (Monday 00:00 local time of his first zone, else his country's time zone, else
 * the trip zone's `fallbackTimeZone`):
 * completed or still running; a trip cancelled without a paid end frees its amount; a reversal does not.
 */
export async function weekCreditUsed(ex: Executor, driverId: string, exceptTripId: string | null, now: Date, fallbackTimeZone?: string | null): Promise<number> {
  const row = await sql<{ used: string }>`
    WITH w AS (
      SELECT coalesce(z.time_zone, (SELECT cz.time_zone FROM zones cz WHERE cz.country = d.country ORDER BY cz.zone_id LIMIT 1), ${fallbackTimeZone ?? "UTC"}) AS tz
        FROM drivers d LEFT JOIN zones z ON z.zone_id = d.zone_ids[1] WHERE d.driver_id = ${driverId})
    SELECT coalesce(sum(t.movera_credit_minor), 0) AS used
      FROM trips t, w
     WHERE t.driver_id = ${driverId} AND t.trip_id IS DISTINCT FROM ${exceptTripId} AND t.payment_method = 'cash' AND t.movera_credit_minor > 0
       AND coalesce(t.boarded_at, t.started_at) >= (date_trunc('week', ${now}::timestamptz AT TIME ZONE w.tz) AT TIME ZONE w.tz)
       AND NOT (t.status IN ('cancelled_by_rider', 'cancelled_by_driver', 'cancelled_by_admin', 'cancelled_by_system', 'no_show', 'expired', 'failed') AND coalesce(t.payment_status, '') NOT IN ('captured', 'partially_refunded', 'refunded'))`.execute(ex);
  return Number(row.rows[0]?.used ?? 0);
}

type StartTrip = Pick<TripRow, "zone_id" | "payment_method" | "fare_lines"> & Partial<Pick<TripRow, "trip_id" | "driver_id" | "commission_minor">>;

/**
 * Owner 2026-12-11 (contract.json#moveraCredit.commissionCap): Movera never pays from its pocket — the credit of a ride is
 * never above Movera's commission on that ride, so the netting always leaves Movera's net commission at 0 or more.
 */
export const commissionCapOf = (commissionMinor: unknown): number => Math.max(0, Number(commissionMinor ?? 0) || 0);

/**
 * contract.json#moveraCredit.fixedAtStart + owner D6 (weeklyCap.apply): the credit stored on the trip when it starts
 * (boarding): min(the Movera-paid discount, Movera's commission on the ride, the driver's weekly cap − what he already got
 * this week), never below 0, when
 * the switch is ON in the trip's country and the trip is paid in the car; 0 otherwise. `fareLines` = the trip's lines with
 * the discount lowered to the credit (only when the cap lowered it; the rider then pays the difference, never the driver).
 * The switch OFF (or a trip not paid in the car) changes nothing: credit 0, the lines as they are (today's trip).
 */
export async function fixCreditAtStart(ex: Executor, trip: StartTrip, now: Date): Promise<{ creditMinor: number; fareLines: string | null }> {
  const none = { creditMinor: 0, fareLines: null };
  if (trip.payment_method !== "cash") return none;
  let discount = moveraDiscountOf(trip.fare_lines);
  if (discount <= 0) return none;
  const country = await zoneCountry(ex, trip.zone_id);
  const setting = country ? await creditSetting(ex, country) : null;
  if (!setting?.enabled) return none;
  // The ride's own cap first: never above Movera's commission on this ride (the rider pays the rest in the car).
  let creditMinor = Math.min(discount, commissionCapOf(trip.commission_minor));
  discount = creditMinor;
  if (setting.weeklyCapMinor !== null && trip.driver_id) {
    // One driver's trips are fixed one at a time (his row is locked), so two trips cannot both take the last of the cap.
    await sql`SELECT 1 FROM drivers WHERE driver_id = ${trip.driver_id} FOR UPDATE`.execute(ex);
    const zone = trip.zone_id ? await ex.selectFrom("zones").select("time_zone").where("zone_id", "=", trip.zone_id).executeTakeFirst() : undefined;
    creditMinor = Math.max(0, Math.min(discount, setting.weeklyCapMinor - (await weekCreditUsed(ex, trip.driver_id, trip.trip_id ?? null, now, zone?.time_zone))));
  } else if (setting.weeklyCapMinor !== null) {
    creditMinor = Math.min(discount, setting.weeklyCapMinor);
  }
  const lowered = lowerMoveraLines(trip.fare_lines, creditMinor);
  return { creditMinor, fareLines: lowered ? JSON.stringify(lowered) : null };
}

/** The credit fixed at the start, as a number (fixCreditAtStart without the lowered lines). */
export async function fixMoveraCredit(ex: Executor, trip: StartTrip, now: Date = new Date()): Promise<number> {
  return (await fixCreditAtStart(ex, trip, now)).creditMinor;
}

/**
 * The credit at the paid end (contract.json#moveraCredit.cashDue; owner D4 `order`, WALLET FIRST): the wallet part is
 * taken first (min(wallet, fare), by the caller), then the credit = min(stored credit, fare − wallet part), so the cash
 * to collect is never below 0; the part of the discount that no longer fits is not credited and not kept. The stored
 * credit is the one fixed at the start (a trip that never passed boarding is fixed now). 0 on a trip not paid in the car.
 */
export async function creditAtEnd(ex: Executor, trip: TripRow, fareMinor: number, walletMinor: number, now: Date = new Date(), commissionMinor?: number, ceilingMinor: number | null = null): Promise<number> {
  if (trip.payment_method !== "cash") return 0;
  const stored = trip.movera_credit_minor === null || trip.movera_credit_minor === undefined ? await fixMoveraCredit(ex, trip, now) : Number(trip.movera_credit_minor);
  // commissionCap: never above Movera's commission of the final price (an early end may lower it).
  return Math.max(0, Math.min(stored, ceilingMinor ?? stored, fareMinor - walletMinor, commissionCapOf(commissionMinor ?? trip.commission_minor)));
}

/**
 * The trip columns of a paid end's credit: the amount and, when the credit is below the Movera discount line of a trip
 * that has a credit switch ON (the wallet-first order or the weekly cap lowered it), the lines with the discount lowered
 * to it (contract.json#moveraCredit.views: the receipt's discount line = the entry to the minor unit). A trip without a
 * credit at its start keeps its lines untouched (the switch OFF: today's trip exactly).
 * `ceilingMinor`: a promotion's discount on the ride as it ended (promotions/wire.ts discountAtEnd); its line always follows.
 */
export async function creditEndSet(ex: Executor, trip: TripRow, fareMinor: number, walletMinor: number, fareLinesIn: unknown, now: Date, commissionMinor?: number, ceilingMinor: number | null = null): Promise<{ moveraCredit: number; set: { movera_credit_minor: number; fare_lines?: string } }> {
  // A ride moved to card (payments/cardPays.ts): no credit, but its discount line keeps the same order and ceiling (the
  // wallet first, never above Movera's commission), so the receipt shows exactly what the card did not pay.
  if (isCardMethod(trip.payment_method)) {
    const lines = lowerMoveraLines(fareLinesIn ?? trip.fare_lines, Math.max(0, Math.min(fareMinor - walletMinor, commissionCapOf(commissionMinor ?? trip.commission_minor))));
    return { moveraCredit: 0, set: { movera_credit_minor: 0, ...(lines ? { fare_lines: JSON.stringify(lines) } : {}) } };
  }
  const fixedNow = trip.movera_credit_minor === null || trip.movera_credit_minor === undefined;
  const started = trip.payment_method !== "cash" ? 0 : fixedNow ? await fixMoveraCredit(ex, trip, now) : Number(trip.movera_credit_minor);
  const moveraCredit = trip.payment_method !== "cash" ? 0 : Math.max(0, Math.min(started, ceilingMinor ?? started, fareMinor - walletMinor, commissionCapOf(commissionMinor ?? trip.commission_minor)));
  const lowered = ceilingMinor !== null || started > 0 || (fixedNow && trip.payment_method === "cash" && (await moveraCreditOn(ex, trip.zone_id))) ? lowerMoveraLines(fareLinesIn ?? trip.fare_lines, moveraCredit) : null;
  return { moveraCredit, set: { movera_credit_minor: moveraCredit, ...(lowered ? { fare_lines: JSON.stringify(lowered) } : {}) } };
}

/**
 * contract.json#moveraCredit.write: the movera_credit entry of a paid end, in the caller's transaction. At most one
 * positive entry per trip (earnings_movera_credit_once): a retried completion writes nothing more.
 */
export async function writeMoveraCredit(trx: Trx, trip: Pick<TripRow, "trip_id" | "driver_id" | "currency">, creditMinor: number, now: Date): Promise<void> {
  if (trip.driver_id === null || creditMinor <= 0) return;
  await sql`
    INSERT INTO earnings_entries (entry_id, driver_id, trip_id, kind, currency, amount_minor, at)
    VALUES (${newId("ern", now.getTime())}, ${trip.driver_id}, ${trip.trip_id}, 'movera_credit', ${trip.currency}, ${creditMinor}, ${now})
    ON CONFLICT (trip_id) WHERE kind = 'movera_credit' AND amount_minor > 0 DO NOTHING`.execute(trx);
}

export type ReversalReason = "refund" | "dispute" | "fraud";

/**
 * contract.json#moveraCredit.reversal: one opposite entry (−credit), never an edit or a delete; at most one per trip
 * (earnings_movera_credit_reversal_once). Linked to no payout, so the next payout takes it off (it may go below 0).
 * A trip without a credit gets nothing. Returns the amount reversed (0 when nothing was done).
 */
export async function reverseMoveraCredit(trx: Trx, tripId: string, reason: ReversalReason, now: Date): Promise<number> {
  const credit = await trx.selectFrom("earnings_entries").select(["driver_id", "currency", "amount_minor"]).where("trip_id", "=", tripId).where("kind", "=", "movera_credit").where("amount_minor", ">", "0").executeTakeFirst();
  if (!credit) return 0;
  const amount = Number(credit.amount_minor);
  const wrote = await sql<{ entry_id: string }>`
    INSERT INTO earnings_entries (entry_id, driver_id, trip_id, kind, currency, amount_minor, at)
    VALUES (${newId("ern", now.getTime())}, ${credit.driver_id}, ${tripId}, 'movera_credit', ${credit.currency}, ${-amount}, ${now})
    ON CONFLICT (trip_id) WHERE kind = 'movera_credit' AND amount_minor < 0 DO NOTHING
    RETURNING entry_id`.execute(trx);
  if (wrote.rows.length === 0) return 0;
  await trx.updateTable("trips").set({ movera_credit_reversed_at: now }).where("trip_id", "=", tripId).where("movera_credit_reversed_at", "is", null).execute();
  console.info(JSON.stringify({ msg: "movera credit reversed", tripId, reason, amountMinor: amount }));
  return amount;
}
