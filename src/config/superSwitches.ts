import { audit } from "../admin/audit.js";
import { requireFreshSecondFactor, type SecondFactorProof } from "../admin/secondFactor.js";
import { enrolledAt } from "../admin/totp.js";
import type { Trx } from "../db/db.js";
import type { ConfigDoc } from "../db/schema.js";
import { ApiError, badRequest } from "../http/errors.js";
import { BANK_DETAILS_SWITCH } from "./bankDetailsMode.js";
import { BANK_PAYOUTS_SWITCH } from "./bankPayouts.js";

/**
 * The per-zone switches of DriverAppConfig that only a Super admin changes: contract.json#bankPayouts (v0.18.271, v0.18.272,
 * v0.18.300) and, by the same rule on the same paths, contract.json#driverBankDetails.modeSwitch (v0.18.281). A draft save
 * needs no code (nothing is live yet); the publish that makes another value live needs a reason and a fresh code.
 */
type Doc = Record<string, unknown>;
export type SuperSwitch = {
  key: string;
  /** The value that counts (a missing or unreadable one = the safe one). */
  valueOf: (document: unknown) => boolean | string;
  /** Stored when the key is removed while the live document has it. */
  off: Doc;
  valid: (part: Doc) => boolean;
  invalid: string;
  name: string;
  publishOnly: string;
  action: string;
  /** A value a country's Standard never gets, for every role (absent = none). */
  standard?: { refused: (value: boolean | string) => boolean; reason: string; message: string };
};
const DOC: ConfigDoc = "driver_app_config";
const SWITCHES: readonly SuperSwitch[] = [BANK_PAYOUTS_SWITCH, BANK_DETAILS_SWITCH];
export const SUPER_SWITCH_KEYS: readonly string[] = SWITCHES.map((s) => s.key);
const isObject = (value: unknown): value is Doc => value !== null && typeof value === "object" && !Array.isArray(value);
const superOnly = (s: SuperSwitch) => new ApiError("forbidden", `Only a super admin can change ${s.name}.`, { reason: "super_admin_only" });

/** A changed value the country's Standard never gets: refused for every role, before the role is looked at. */
function refuseOnStandard(s: SuperSwitch, standard: boolean, next: unknown): void {
  if (standard && s.standard?.refused(s.valueOf(next))) throw new ApiError("conflict", s.standard.message, { reason: s.standard.reason });
}

/** The document without the switches: a document copied into a zone never carries them (bankPayouts.copiedDocuments). */
export function withoutSuperSwitches(doc: ConfigDoc, document: Doc): Doc {
  if (doc !== DOC) return document;
  const rest = { ...document };
  for (const key of SUPER_SWITCH_KEYS) delete rest[key];
  return rest;
}

/** A draft that leaves a switch out is published with the live value (bankPayouts.kept). */
export function withLiveSuperSwitches(doc: ConfigDoc, document: Doc, live: unknown): Doc {
  if (doc !== DOC || !isObject(live)) return document;
  const missing = SUPER_SWITCH_KEYS.filter((key) => !(key in document) && key in live);
  return missing.length === 0 ? document : { ...document, ...Object.fromEntries(missing.map((key) => [key, structuredClone(live[key])])) };
}

/** removeKeys names a switch: none when the live document has none, else the safe value is stored (bankPayouts.kept). */
export function superSwitchesRemoved(doc: ConfigDoc, sent: unknown, removeKeys: readonly string[], live: unknown): unknown {
  if (doc !== DOC || !isObject(sent) || !isObject(live)) return sent;
  const removed = SWITCHES.filter((s) => removeKeys.includes(s.key) && !(s.key in sent) && s.key in live);
  return removed.length === 0 ? sent : { ...sent, ...Object.fromEntries(removed.map((s) => [s.key, { ...s.off }])) };
}

/** A draft save: a valid value, and only a Super admin stores another one than the stored value (bankPayouts.draftSave). */
export function checkSuperSwitchesDraft(doc: ConfigDoc, stored: unknown, next: unknown, role: string | undefined, standard: boolean): void {
  if (doc !== DOC || !isObject(next)) return;
  for (const s of SWITCHES) {
    const part = next[s.key];
    if (part !== undefined && !(isObject(part) && s.valid(part))) throw badRequest(`The driver_app_config document is not valid: ${s.invalid}.`, "invalid_document");
    if (s.valueOf(stored) === s.valueOf(next)) continue;
    refuseOnStandard(s, standard, next);
    if (role !== "super") throw superOnly(s);
  }
}

/**
 * A restore, or going back to the Standard, never changes a live value (bankPayouts.whoMayChange): they carry no code.
 * `next` null = the zone's own document goes away. A restored version that does not have the key keeps the live value.
 */
export function refuseSuperSwitchChange(doc: ConfigDoc, live: unknown, next: Doc | null, role: string | undefined, standard: boolean): void {
  if (doc !== DOC) return;
  for (const s of SWITCHES) {
    if ((next !== null && !(s.key in next)) || s.valueOf(live) === s.valueOf(next)) continue;
    refuseOnStandard(s, standard, next);
    if (role !== "super") throw superOnly(s);
    throw new ApiError("conflict", `Only a publish changes ${s.name}.`, { reason: s.publishOnly });
  }
}

export type SuperSwitchPublish = { zoneId: string; standard: boolean; adminId: string; role: string | undefined; note: string | undefined; proof: SecondFactorProof | undefined };

/**
 * The publish that makes another value live (bankPayouts.changeAtPublish): a Super admin, a reason, one fresh code (also when
 * both switches change), and one audit row per switch in the same transaction. Every refusal rolls the whole publish back.
 */
export async function publishSuperSwitches(trx: Trx, doc: ConfigDoc, live: unknown, next: unknown, by: SuperSwitchPublish, now: Date): Promise<void> {
  if (doc !== DOC) return;
  const changed = SWITCHES.filter((s) => s.valueOf(live) !== s.valueOf(next));
  if (changed.length === 0) return;
  for (const s of changed) refuseOnStandard(s, by.standard, next);
  if (by.role !== "super") throw superOnly(changed[0]!);
  const reason = (by.note ?? "").trim();
  if (reason.length < 3 || reason.length > 300) throw badRequest("Write a reason (3 to 300 characters).", "reason_required");
  if (!(await enrolledAt(trx, by.adminId))) throw new ApiError("forbidden", "Set up two-step sign-in for your own account first.", { reason: "totp_not_enrolled" });
  await requireFreshSecondFactor(trx, by.adminId, by.proof ?? {}, now);
  for (const s of changed) await audit(trx, { adminId: by.adminId, action: s.action, targetType: "zone", targetId: by.zoneId, zoneId: by.zoneId, detail: { before: s.valueOf(live), after: s.valueOf(next), reason }, at: now });
}
