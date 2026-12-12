import { sql } from "kysely";
import { contract } from "../contract/contract.js";
import { liveDocument, standardKey } from "../config/service.js";
import type { Executor, Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { zoneCountry } from "../notifications/noticeLanguage.js";
import { debtOf } from "../rules/commission.js";
import { commissionCapOf, creditSetting, moveraDiscountOf } from "./moveraCredit.js";

/**
 * v0.18.209 (contract.json#moveraCredit.taximeter and .receiptNumber; owner 2026-12-11; Fable build order B):
 * - Sweden: the FULL fare goes in the taximeter as a fixed price, keyed before the trip; the payment is split: what the
 *   rider pays in the car + the Movera part as "faktura/kredit Movera". Never the taximeter's discount button.
 *   TripProjection.taximeter (driver view only) and CompletePreview.taximeter { fixedPrice, collectFromRider, moveraPart,
 *   final }, behind CountryRules.moveraCredit.taximeterLine.enabled (country standard, default false, read only with the
 *   credit switch ON), read once at accept and kept on the trip (trips.taximeter_line). OFF: the field is absent.
 * - A running receipt number per country and year (SE-2027-000123), given once in the paid end's transaction of every
 *   trip; one counter row per country and year (receipt_sequences), so a rolled-back completion takes none: gap-free.
 */

type Money = { amountMinor: number; currency: string };
export type Taximeter = { fixedPrice: Money; collectFromRider: Money; moveraPart: Money; final: boolean; keyedPrice?: Money; earlierFee?: Money };

const DEFAULT = (contract as unknown as { configDefaults: { moveraCredit: { taximeterLine: { enabled: boolean } } } }).configDefaults.moveraCredit.taximeterLine;

/** CountryRules.moveraCredit.taximeterLine.enabled of a country standard (the contract default when never set). */
export async function taximeterLineSetting(ex: Executor, country: string): Promise<boolean> {
  const doc = (await liveDocument<{ moveraCredit?: { taximeterLine?: { enabled?: unknown } } }>(ex, "country_rules", standardKey(country)))?.document;
  const own = doc?.moveraCredit?.taximeterLine?.enabled;
  return typeof own === "boolean" ? own : DEFAULT.enabled;
}

/**
 * contract.json#moveraCredit.taximeter.setting.fixedAtAccept / .field: the value kept on the trip when a driver accepts
 * it — true only for a pay-in-car trip whose country has the credit switch AND the taximeter line ON and whose fare has
 * a Movera discount line then (the split is shown from accept and stays to the end); null otherwise (never shown: the
 * column as before, every answer byte-identical).
 */
export async function taximeterLineAtAccept(ex: Executor, trip: Pick<TripRow, "zone_id" | "payment_method" | "fare_lines">): Promise<true | null> {
  if (trip.payment_method !== "cash" || !(moveraDiscountOf(trip.fare_lines) > 0)) return null;
  const country = await zoneCountry(ex, trip.zone_id);
  if (!country || !(await creditSetting(ex, country)).enabled) return null;
  return (await taximeterLineSetting(ex, country)) ? true : null;
}

const money = (amountMinor: number, currency: string): Money => ({ amountMinor, currency });

/**
 * TripProjection.taximeter (driver view only; contract.json#moveraCredit.taximeter.field / final): from accepted, on a
 * pay-in-car trip that showed the split (trips.taximeter_line, set at accept). Once shown it stays to the end: from
 * boarding the Movera part is the stored credit, 0 when the weekly cap used it up or the discount was removed at
 * boarding (then the driver collects the full fare). Not on a trip cancelled without a paid end. `paidEnd` = the
 * projection's isPaidEnd. collectFromRider + moveraPart + walletApplied = fixedPrice; keyedPrice from boarding.
 */
export function taximeterOf(row: TripRow, paidEnd: boolean): Taximeter | null {
  if (row.taximeter_line !== true || row.payment_method !== "cash" || row.accepted_at === null || row.driver_id === null) return null;
  if (row.ended_at !== null && !paidEnd) return null;
  const fare = Number(row.fare_minor ?? 0);
  const wallet = Math.min(fare, Math.max(0, Number(row.wallet_applied_minor ?? 0)));
  const boarded = row.boarded_at !== null && row.boarded_at !== undefined;
  // final: the stored credit (fixed at boarding with the weekly cap; 0 = none), wallet first, as TripProjection.moveraCredit.
  // expected: min(the Movera discount, Movera's commission on the ride, fare − the wallet part known now).
  const moveraPart = boarded
    ? Math.max(0, Math.min(Number(row.movera_credit_minor ?? 0) || 0, fare - wallet))
    : Math.max(0, Math.min(moveraDiscountOf(row.fare_lines), commissionCapOf(row.commission_minor), fare - wallet));
  return { ...splitOf(fare, debtOf(row.fare_lines), fare - wallet - moveraPart, moveraPart, boarded, row.currency), ...keyedOf(row) };
}

/**
 * contract.json#moveraCredit.taximeter.earlierFee: an earlier trip's unpaid fee is never in the taximeter. fixedPrice =
 * this ride's fare (total − the outstanding_fee lines); of the cash to collect, the fee's part (min(fee, cash), as
 * completePreview.cashDueSplit) is its own line earlierFee and collectFromRider is the ride's part.
 */
const splitOf = (total: number, debt: number, cash: number, moveraPart: number, final: boolean, currency: string): Taximeter => {
  const feeCash = Math.max(0, Math.min(debt, cash));
  return { fixedPrice: money(total - debt, currency), collectFromRider: money(cash - feeCash, currency), moveraPart: money(moveraPart, currency), final, ...(feeCash > 0 ? { earlierFee: money(feeCash, currency) } : {}) };
};

/** Taximeter.keyedPrice: the fixed price keyed at boarding (absent before boarding or on a trip boarded before 0170). */
const keyedOf = (row: Pick<TripRow, "taximeter_keyed_minor" | "currency">): { keyedPrice?: Money } =>
  row.taximeter_keyed_minor === null || row.taximeter_keyed_minor === undefined ? {} : { keyedPrice: money(Number(row.taximeter_keyed_minor), row.currency) };

/** CompletePreview.taximeter (final): from the frozen price; null unless the trip showed the split (credit 0 allowed). */
export function previewTaximeter(trip: Pick<TripRow, "taximeter_line" | "payment_method" | "currency" | "taximeter_keyed_minor">, fare: number, moveraCredit: number, cashDue: number, fareLines: unknown): Taximeter | null {
  if (trip.taximeter_line !== true || trip.payment_method !== "cash") return null;
  // The frozen numbers: cashDue = fare − wallet − credit (cashPart on a pay-in-car trip); fare holds an earlier fee.
  return { ...splitOf(fare, debtOf(fareLines), cashDue, Math.max(0, moveraCredit), true, trip.currency), ...keyedOf(trip) };
}

/** Taximeter.keyedPrice: this ride's fare as shown just before boarding (what the driver keyed before the trip). */
export const keyedPriceAtBoarding = (trip: Pick<TripRow, "fare_minor" | "fare_lines">): number => Number(trip.fare_minor ?? 0) - debtOf(trip.fare_lines);

/* ------------------------------------------------------------------------------------------------ receipt number */

/** contract.json#moveraCredit.receiptNumber.format: CC-YYYY-NNNNNN (at least 6 digits). */
export const receiptNumberText = (country: string, year: number, n: number): string => `${country}-${year}-${String(n).padStart(6, "0")}`;

/**
 * The receipt number of a paid end, as the trip column to write in the SAME update as the paid end (so the stored trip
 * event and every view carry it), in the caller's transaction. Empty when the trip already has one (a retried
 * completion) or its zone has no country. The next number of the country and year (the paid end's year in the zone's
 * time zone) is taken on the counter row, locked until commit: parallel completions queue there and a rollback gives the
 * number back, so the numbers are 1, 2, 3, … with no gap, and the unique index (0170) means never twice.
 */
export async function receiptNumberSet(trx: Trx, trip: Pick<TripRow, "trip_id" | "zone_id" | "receipt_number">, endedAt: Date): Promise<{ receipt_number?: string }> {
  if (trip.receipt_number) return {};
  const zone = trip.zone_id ? await trx.selectFrom("zones").select(["country", "time_zone"]).where("zone_id", "=", trip.zone_id).executeTakeFirst() : undefined;
  if (!zone?.country) return {};
  const year = Number((await sql<{ y: number }>`SELECT extract(year FROM (${endedAt}::timestamptz AT TIME ZONE ${zone.time_zone || "UTC"}))::int AS y`.execute(trx)).rows[0]!.y);
  const next = await sql<{ n: string }>`
    INSERT INTO receipt_sequences (country, year, last_number) VALUES (${zone.country}, ${year}, 1)
    ON CONFLICT (country, year) DO UPDATE SET last_number = receipt_sequences.last_number + 1
    RETURNING last_number AS n`.execute(trx);
  return { receipt_number: receiptNumberText(zone.country, year, Number(next.rows[0]!.n)) };
}
