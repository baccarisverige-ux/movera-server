import { sql, type RawBuilder } from "kysely";
import type { ConfigDoc } from "../db/schema.js";
import type { SuperSwitch } from "./superSwitches.js";

/**
 * contract.json#bankPayouts (v0.18.271, v0.18.272, v0.18.300): one switch per zone in front of the card job's transfers to
 * the drivers' banks: DriverAppConfig.bankPayouts { on } of the zone's OWN live document. Missing = off; the country
 * standard's value is never used. Who may change it: superSwitches.ts. What it stops: payments/connect.ts.
 */
export const BANK_PAYOUTS_KEY = "bankPayouts";
const DOC: ConfigDoc = "driver_app_config";
type Doc = Record<string, unknown>;
const isObject = (value: unknown): value is Doc => value !== null && typeof value === "object" && !Array.isArray(value);

/** Only `on: true` is on: a missing or unreadable value is off. */
export const bankPayoutsOnIn = (document: unknown): boolean => isObject(document) && isObject(document[BANK_PAYOUTS_KEY]) && document[BANK_PAYOUTS_KEY]["on"] === true;

/** SQL: the zone `zoneId` (a column reference, may be null) has the switch on in its own live document. */
export const bankPayoutsOnSql = (zoneId: RawBuilder<unknown>) =>
  sql<boolean>`EXISTS (SELECT 1 FROM config_live bp WHERE bp.doc = ${DOC} AND bp.zone_id = ${zoneId} AND bp.document #> '{bankPayouts,on}' = 'true'::jsonb)`;

export const BANK_PAYOUTS_SWITCH: SuperSwitch = {
  key: BANK_PAYOUTS_KEY,
  valueOf: bankPayoutsOnIn,
  off: { on: false },
  valid: (part) => Object.keys(part).every((key) => key === "on") && (part["on"] === undefined || typeof part["on"] === "boolean"),
  invalid: "bankPayouts.on must be true or false",
  name: "bank payouts to drivers",
  publishOnly: "bank_payouts_publish_only",
  action: "payout.bank_payouts_switch",
  // A country's Standard is never turned on (bankPayouts.standardRefused). Turning an old value off stays possible.
  standard: { refused: (value) => value === true, reason: "bank_payouts_zone_only", message: "Bank payouts to drivers are switched on or off in each zone, not in the country's Standard." },
};
