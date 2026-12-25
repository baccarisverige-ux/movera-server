import { sql, type RawBuilder } from "kysely";
import { audit } from "../admin/audit.js";
import { requireFreshSecondFactor, type SecondFactorProof } from "../admin/secondFactor.js";
import { enrolledAt } from "../admin/totp.js";
import type { Executor, Trx } from "../db/db.js";
import type { ConfigDoc } from "../db/schema.js";
import { ApiError, badRequest } from "../http/errors.js";

/**
 * contract.json#bankPayouts (v0.18.271, v0.18.272, v0.18.300): one switch per zone in front of the card job's transfers to
 * the drivers' banks: DriverAppConfig.bankPayouts { on } of the zone's OWN live document. Missing = off; the country
 * standard's value is never used. Here: what it is, and who may change it. What it stops: payments/connect.ts.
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

export async function isBankPayoutsOn(ex: Executor, zoneId: string | null | undefined): Promise<boolean> {
  if (!zoneId) return false;
  return (await sql<{ on: boolean }>`SELECT ${bankPayoutsOnSql(sql`${zoneId}`)} AS on`.execute(ex)).rows[0]!.on;
}

/**
 * SQL: bank payouts are on for the payout `payoutId`: in its own zone; one without a zone follows the zone its driver is in
 * now, their first (bankPayouts.noZone). A driver without any zone: off, the payout waits.
 */
export const payoutZoneOnSql = (payoutId: RawBuilder<unknown>) =>
  sql<boolean>`EXISTS (SELECT 1 FROM payouts zp JOIN drivers zd ON zd.driver_id = zp.driver_id WHERE zp.payout_id = ${payoutId} AND ${bankPayoutsOnSql(sql`coalesce(zp.zone_id, zd.zone_ids[1])`)})`;

export async function isPayoutZoneOn(ex: Executor, payoutId: string): Promise<boolean> {
  return (await sql<{ on: boolean }>`SELECT ${payoutZoneOnSql(sql`${payoutId}`)} AS on`.execute(ex)).rows[0]!.on;
}

/** The document without the switch: a document copied into a zone never carries it (bankPayouts.copiedDocuments). */
export function withoutBankPayouts(doc: ConfigDoc, document: Doc): Doc {
  if (doc !== DOC || !(BANK_PAYOUTS_KEY in document)) return document;
  const { [BANK_PAYOUTS_KEY]: _dropped, ...rest } = document;
  void _dropped;
  return rest;
}

/** A draft that carries no switch is published with the live value (bankPayouts.kept). */
export function withLiveBankPayouts(doc: ConfigDoc, document: Doc, live: unknown): Doc {
  if (doc !== DOC || BANK_PAYOUTS_KEY in document || !isObject(live) || !(BANK_PAYOUTS_KEY in live)) return document;
  return { ...document, [BANK_PAYOUTS_KEY]: structuredClone(live[BANK_PAYOUTS_KEY]) };
}

/** removeKeys names the switch: none when the live document has none, else off is stored (bankPayouts.kept). */
export function bankPayoutsRemoved(doc: ConfigDoc, sent: unknown, removeKeys: readonly string[], live: unknown): unknown {
  if (doc !== DOC || !removeKeys.includes(BANK_PAYOUTS_KEY) || !isObject(sent) || BANK_PAYOUTS_KEY in sent) return sent;
  return isObject(live) && BANK_PAYOUTS_KEY in live ? { ...sent, [BANK_PAYOUTS_KEY]: { on: false } } : sent;
}

const superOnly = () => new ApiError("forbidden", "Only a super admin can change bank payouts to drivers.", { reason: "super_admin_only" });

/** A country's Standard is never turned on (bankPayouts.standardRefused): refused for every role. Turning an old value off stays possible. */
function refuseOnStandard(standard: boolean, before: unknown, after: unknown): void {
  if (standard && bankPayoutsOnIn(after) && !bankPayoutsOnIn(before)) throw new ApiError("conflict", "Bank payouts to drivers are switched on or off in each zone, not in the country's Standard.", { reason: "bank_payouts_zone_only" });
}

/** A draft save: the value is on or off, and only a Super admin stores another one than the stored value (bankPayouts.draftSave). */
export function checkBankPayoutsDraft(doc: ConfigDoc, stored: unknown, next: unknown, role: string | undefined, standard: boolean): void {
  if (doc !== DOC || !isObject(next)) return;
  const part = next[BANK_PAYOUTS_KEY];
  const valid = isObject(part) && Object.keys(part).every((key) => key === "on") && (part["on"] === undefined || typeof part["on"] === "boolean");
  if (part !== undefined && !valid) throw badRequest("The driver_app_config document is not valid: bankPayouts.on must be true or false.", "invalid_document");
  refuseOnStandard(standard, stored, next);
  if (bankPayoutsOnIn(stored) !== bankPayoutsOnIn(next) && role !== "super") throw superOnly();
}

/** A restore, or going back to the Standard, never changes the live value (bankPayouts.whoMayChange): they carry no code. */
export function refuseBankPayoutsChange(doc: ConfigDoc, live: unknown, next: unknown, role: string | undefined, standard: boolean): void {
  if (doc !== DOC || bankPayoutsOnIn(live) === bankPayoutsOnIn(next)) return;
  refuseOnStandard(standard, live, next);
  if (role !== "super") throw superOnly();
  throw new ApiError("conflict", "Bank payouts to drivers are changed only with a publish.", { reason: "bank_payouts_publish_only" });
}

export type BankPayoutsPublish = { zoneId: string; standard: boolean; adminId: string; role: string | undefined; note: string | undefined; proof: SecondFactorProof | undefined };

/**
 * The publish that makes another value live (bankPayouts.changeAtPublish): a Super admin, a reason, a fresh code, and one
 * audit row in the same transaction. Every refusal rolls the whole publish back.
 */
export async function publishBankPayoutsChange(trx: Trx, doc: ConfigDoc, live: unknown, next: unknown, by: BankPayoutsPublish, now: Date): Promise<void> {
  if (doc !== DOC) return;
  const before = bankPayoutsOnIn(live);
  const after = bankPayoutsOnIn(next);
  if (before === after) return;
  refuseOnStandard(by.standard, live, next);
  if (by.role !== "super") throw superOnly();
  const reason = (by.note ?? "").trim();
  if (reason.length < 3 || reason.length > 300) throw badRequest("Write a reason (3 to 300 characters).", "reason_required");
  if (!(await enrolledAt(trx, by.adminId))) throw new ApiError("forbidden", "Set up two-step sign-in for your own account first.", { reason: "totp_not_enrolled" });
  await requireFreshSecondFactor(trx, by.adminId, by.proof ?? {}, now);
  await audit(trx, { adminId: by.adminId, action: "payout.bank_payouts_switch", targetType: "zone", targetId: by.zoneId, zoneId: by.zoneId, detail: { before, after, reason }, at: now });
}
