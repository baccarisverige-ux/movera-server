import { sql } from "kysely";
import { contract } from "../contract/contract.js";
import { liveDocument, standardKey } from "../config/service.js";
import type { Executor, Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { newId } from "../ids.js";
import { zoneCountry } from "../notifications/noticeLanguage.js";

/**
 * v0.18.209 (contract.json#moveraCredit; Lane B job 1, Rules plan/LANE-B-JOB1-STEPS-S2.md; owner 2026-12-08 "Movera
 * pays (Recommended)"): a rider discount paid by Movera on a pay-in-car trip. The driver earns on the full fare; the rider
 * pays fare − credit − wallet part in the car; Movera credits the driver one movera_credit entry (+credit) in the same
 * transaction as the paid end. The switch CountryRules.moveraCredit.enabled (country standard, default false everywhere)
 * gates only the credit: OFF = today's behaviour exactly. No discount source exists yet (promotions come later); the only
 * source is a fare line { code: discount, paidBy: movera } (a memo line outside the total).
 */

const DEFAULT = (contract as unknown as { configDefaults: { moveraCredit: { enabled: boolean } } }).configDefaults.moveraCredit;

type Line = { code?: string; amount?: { amountMinor?: number | string }; paidBy?: string };

/** CountryRules.moveraCredit.enabled of the trip zone's country standard (a zone's own value is ignored). */
export async function moveraCreditOn(ex: Executor, zoneId: string | null): Promise<boolean> {
  const country = await zoneCountry(ex, zoneId);
  if (!country) return false;
  const doc = (await liveDocument<{ moveraCredit?: { enabled?: unknown } }>(ex, "country_rules", standardKey(country)))?.document;
  const enabled = doc?.moveraCredit?.enabled;
  return typeof enabled === "boolean" ? enabled : DEFAULT.enabled;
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
 * contract.json#moveraCredit.fixedAtStart: the credit stored on the trip when it starts (boarding): the Movera-paid
 * discount when the switch is ON in the trip's country and the trip is paid in the car; 0 otherwise.
 */
export async function fixMoveraCredit(ex: Executor, trip: Pick<TripRow, "zone_id" | "payment_method" | "fare_lines">): Promise<number> {
  if (trip.payment_method !== "cash") return 0;
  const discount = moveraDiscountOf(trip.fare_lines);
  if (discount <= 0) return 0;
  return (await moveraCreditOn(ex, trip.zone_id)) ? discount : 0;
}

/**
 * The credit at the paid end (contract.json#moveraCredit.cashDue): the stored credit (fixed at the start; a trip that
 * never passed boarding is fixed now), never above what the rider still owes after the wallet, so the cash to collect is
 * never below 0. 0 on a trip not paid in the car.
 */
export async function creditAtEnd(ex: Executor, trip: TripRow, fareMinor: number, walletMinor: number): Promise<number> {
  if (trip.payment_method !== "cash") return 0;
  const stored = trip.movera_credit_minor === null || trip.movera_credit_minor === undefined ? await fixMoveraCredit(ex, trip) : Number(trip.movera_credit_minor);
  return Math.max(0, Math.min(stored, fareMinor - walletMinor));
}

/**
 * contract.json#moveraCredit.write: the movera_credit entry of a paid end, in the caller's transaction. At most one
 * positive entry per trip and source (earnings_movera_credit_once, widened by 0167): a retried completion writes nothing
 * more. Source discount (NULL, Lane B) or wallet (the rider's Movera balance paid that part, Rules WALLET-STEPS-S2 b1).
 */
export async function writeMoveraCredit(trx: Trx, trip: Pick<TripRow, "trip_id" | "driver_id" | "currency">, creditMinor: number, now: Date, source: CreditSource = "discount"): Promise<void> {
  if (trip.driver_id === null || creditMinor <= 0) return;
  await sql`
    INSERT INTO earnings_entries (entry_id, driver_id, trip_id, kind, currency, amount_minor, at, credit_source)
    VALUES (${newId("ern", now.getTime())}, ${trip.driver_id}, ${trip.trip_id}, 'movera_credit', ${trip.currency}, ${creditMinor}, ${now}, ${source === "wallet" ? "wallet" : null})
    ON CONFLICT (trip_id, (coalesce(credit_source, 'discount'))) WHERE kind = 'movera_credit' AND amount_minor > 0 DO NOTHING`.execute(trx);
}

export type CreditSource = "discount" | "wallet";

export type ReversalReason = "refund" | "dispute" | "fraud";

/**
 * contract.json#moveraCredit.reversal: one opposite entry (−credit) per credit (discount and wallet each), never an
 * edit or a delete; at most one per trip and source (earnings_movera_credit_reversal_once). Linked to no payout, so the
 * next payout takes it off (it may go below 0). A trip without a credit gets nothing. Returns the amount reversed (0 when
 * nothing was done).
 */
export async function reverseMoveraCredit(trx: Trx, tripId: string, reason: ReversalReason, now: Date): Promise<number> {
  const credits = await trx.selectFrom("earnings_entries").select(["driver_id", "currency", "amount_minor", "credit_source"]).where("trip_id", "=", tripId).where("kind", "=", "movera_credit").where("amount_minor", ">", "0").orderBy("entry_id").execute();
  let reversed = 0;
  let discountReversed = false;
  for (const credit of credits) {
    const amount = Number(credit.amount_minor);
    const wrote = await sql<{ entry_id: string }>`
      INSERT INTO earnings_entries (entry_id, driver_id, trip_id, kind, currency, amount_minor, at, credit_source)
      VALUES (${newId("ern", now.getTime())}, ${credit.driver_id}, ${tripId}, 'movera_credit', ${credit.currency}, ${-amount}, ${now}, ${credit.credit_source})
      ON CONFLICT (trip_id, (coalesce(credit_source, 'discount'))) WHERE kind = 'movera_credit' AND amount_minor < 0 DO NOTHING
      RETURNING entry_id`.execute(trx);
    if (wrote.rows.length === 0) continue;
    reversed += amount;
    if (credit.credit_source !== "wallet") discountReversed = true;
    console.info(JSON.stringify({ msg: "movera credit reversed", tripId, reason, source: credit.credit_source ?? "discount", amountMinor: amount }));
  }
  // trips.movera_credit_reversed_at speaks of the discount credit (TripProjection.moveraCreditReversed).
  if (discountReversed) await trx.updateTable("trips").set({ movera_credit_reversed_at: now }).where("trip_id", "=", tripId).where("movera_credit_reversed_at", "is", null).execute();
  return reversed;
}
