import { sql, type RawBuilder } from "kysely";
import type { Executor } from "../db/db.js";
import type { ConfigDoc } from "../db/schema.js";
import { bankPayoutsOnSql } from "./bankPayouts.js";
import type { SuperSwitch } from "./superSwitches.js";

/**
 * contract.json#driverBankDetails.mode (v0.18.281): how a zone's drivers give their bank: DriverAppConfig.bankDetails
 * { mode: stripe | typed } of the zone's OWN live document. Missing = stripe; the country standard's value is never used.
 */
export const BANK_DETAILS_KEY = "bankDetails";
const DOC: ConfigDoc = "driver_app_config";
export type BankDetailsMode = "stripe" | "typed";
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** Only `mode: "typed"` is typed: a missing or unreadable value is stripe. */
export const bankDetailsModeIn = (document: unknown): BankDetailsMode => (isObject(document) && isObject(document[BANK_DETAILS_KEY]) && document[BANK_DETAILS_KEY]["mode"] === "typed" ? "typed" : "stripe");

const typedSql = (zoneId: RawBuilder<unknown>) =>
  sql<boolean>`EXISTS (SELECT 1 FROM config_live bd WHERE bd.doc = ${DOC} AND bd.zone_id = ${zoneId} AND bd.document #> '{bankDetails,mode}' = '"typed"'::jsonb)`;

export async function zoneBankDetailsMode(ex: Executor, zoneId: string | null | undefined): Promise<BankDetailsMode> {
  if (!zoneId) return "stripe";
  return (await sql<{ typed: boolean }>`SELECT ${typedSql(sql`${zoneId}`)} AS typed`.execute(ex)).rows[0]!.typed ? "typed" : "stripe";
}

/**
 * SQL: the card job sends the payouts of the zone `zoneId` (a column reference, may be null) to the drivers' Stripe
 * accounts: its bank payouts switch is on and its drivers do not type their bank (beforeTyped.oneWayOnly: one way per zone).
 */
export const cardJobPaysSql = (zoneId: RawBuilder<unknown>) => sql<boolean>`(${bankPayoutsOnSql(zoneId)} AND NOT ${typedSql(zoneId)})`;

export async function cardJobPays(ex: Executor, zoneId: string | null | undefined): Promise<boolean> {
  if (!zoneId) return false;
  return (await sql<{ pays: boolean }>`SELECT ${cardJobPaysSql(sql`${zoneId}`)} AS pays`.execute(ex)).rows[0]!.pays;
}

/**
 * driverBankDetails.approvedBank.payoutDay: the weekly day may be shown for a payout of this zone: the card job pays there, or
 * its drivers type their bank and staff pay by hand.
 */
export const payoutDayInZone = async (ex: Executor, zoneId: string | null | undefined): Promise<boolean> => (await zoneBankDetailsMode(ex, zoneId)) === "typed" || (await cardJobPays(ex, zoneId));

/**
 * SQL: the card job sends the payout `payoutId`: cardJobPaysSql in its own zone; one without a zone follows the zone its
 * driver is in now, their first (bankPayouts.noZone). A driver without any zone: no, the payout waits.
 */
export const cardJobPaysPayoutSql = (payoutId: RawBuilder<unknown>) =>
  sql<boolean>`EXISTS (SELECT 1 FROM payouts zp JOIN drivers zd ON zd.driver_id = zp.driver_id WHERE zp.payout_id = ${payoutId} AND ${cardJobPaysSql(sql`coalesce(zp.zone_id, zd.zone_ids[1])`)})`;

export async function cardJobPaysPayout(ex: Executor, payoutId: string): Promise<boolean> {
  return (await sql<{ pays: boolean }>`SELECT ${cardJobPaysPayoutSql(sql`${payoutId}`)} AS pays`.execute(ex)).rows[0]!.pays;
}

/** GET /driver/config: the mode that counts in the zone, also when the document is the country's standard. */
export async function withBankDetailsMode(ex: Executor, document: Record<string, unknown>, zoneId: string): Promise<Record<string, unknown>> {
  return BANK_DETAILS_KEY in document ? { ...document, [BANK_DETAILS_KEY]: { mode: await zoneBankDetailsMode(ex, zoneId) } } : document;
}

export const BANK_DETAILS_SWITCH: SuperSwitch = {
  key: BANK_DETAILS_KEY,
  valueOf: bankDetailsModeIn,
  off: { mode: "stripe" },
  valid: (part) => Object.keys(part).every((key) => key === "mode") && (part["mode"] === undefined || part["mode"] === "stripe" || part["mode"] === "typed"),
  invalid: "bankDetails.mode must be stripe or typed",
  name: "how drivers add their bank",
  publishOnly: "bank_details_publish_only",
  action: "bank_details.mode_switch",
};
