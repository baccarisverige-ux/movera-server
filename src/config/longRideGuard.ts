import { sql } from "kysely";
import { contract } from "../contract/contract.js";
import type { ConfigDoc } from "../db/schema.js";
import type { Trx } from "../db/db.js";
import { ApiError } from "../http/errors.js";

/**
 * v0.18.236 (contract.json#longRide.settings; this setting can raise a rider's price): only a super admin changes
 * DriverAppConfig.longRide, on every way it can be written: a save, a publish (also of a super admin's waiting draft),
 * a restore and "use the standard". Another admin's save that sends the stored values, or leaves longRide out, passes.
 * Fails closed: no role = not a super admin. Refused = 403 super_admin_only, nothing saved.
 */
type Doc = Record<string, unknown>;
const KEY = "longRide";
/** The refusals in the admin panel's own English words (contract.json#longRide.adminTexts). */
const WORDS = (contract as unknown as { longRide: { adminTexts: Record<"superAdminOnly" | "vatRuleMissing" | "neverCategoriesMissing" | "neverCategoryUnknown", { en: string }> } }).longRide.adminTexts;

const sorted = (v: unknown): unknown => (v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v).sort().map((k) => [k, sorted((v as Doc)[k])]) : v);
const valueIn = (document: unknown): string | undefined => {
  const v = (document as Doc | null | undefined)?.[KEY];
  return v === undefined ? undefined : JSON.stringify(sorted(v));
};

/** What the scope uses now: its own live document, else its country's standard. */
export async function liveOf(trx: Trx, doc: ConfigDoc, key: string, standard: string): Promise<unknown> {
  const rows = await trx.selectFrom("config_live").select(["zone_id", "document"]).where("doc", "=", doc).where("zone_id", "in", [key, standard]).execute();
  return (rows.find((r) => r.zone_id === key) ?? rows.find((r) => r.zone_id === standard))?.document ?? null;
}

/** 403 super_admin_only when `next` holds another longRide than `now` and the admin is not a super admin. */
export function checkLongRideAdmin(doc: ConfigDoc, now: unknown, next: unknown, role: string | undefined): void {
  if (doc !== "driver_app_config" || role === "super" || valueIn(now) === valueIn(next)) return;
  throw new ApiError("forbidden", WORDS.superAdminOnly.en, { reason: "super_admin_only" });
}

/** A zone's first own document that leaves longRide out takes the standard's, so it never falls back to off unseen. */
export function withStandardLongRide(doc: ConfigDoc, standard: unknown, sent: unknown, removeKeys: readonly string[]): unknown {
  if (doc !== "driver_app_config" || removeKeys.includes(KEY) || !sent || typeof sent !== "object" || KEY in sent) return sent;
  const value = (standard as Doc | null)?.[KEY];
  return value === undefined ? sent : { ...(sent as Doc), [KEY]: value };
}

/** Is mode "on" asked for a whole country? Each zone is switched on by itself; a standard takes off and measure only. */
export const longRideOnInStandard = (doc: ConfigDoc, kind: string, document: unknown): boolean =>
  doc === "driver_app_config" && kind === "standard" && ((document as Doc | null | undefined)?.[KEY] as Doc | undefined)?.["mode"] === "on";

type VatSettings = { vatRatePct: number | null; lineRules: Record<string, { rule: string }> };
const hasDelayRule = (s: VatSettings) => { const r = s.lineRules["delay"]; return r !== undefined && (r.rule !== "country_rate" || s.vatRatePct !== null); };
const lockInvoiceSettings = (trx: Trx, country: string) => sql`SELECT pg_advisory_xact_lock(hashtext(${`invoice_settings:${country}`}))`.execute(trx);

/**
 * The list of car types that are never asked holds known ones only. Mode "on" (saved, published or restored) needs that
 * list in France (empty on purpose is fine) and the VAT rule everywhere: without it a ride with the line gets no invoice.
 */
export async function checkLongRideOn(trx: Trx, country: string, document: unknown): Promise<void> {
  const own = (document as Doc | null | undefined)?.[KEY] as Doc | null | undefined;
  const never = own?.["neverCategories"];
  if (Array.isArray(never) && never.length > 0) {
    const known = (await trx.selectFrom("categories").select("category_id").where("category_id", "in", never.map(String)).execute()).map((c) => c.category_id);
    if (never.some((c) => !known.includes(String(c)))) throw new ApiError("invalid_request", WORDS.neverCategoryUnknown.en, { reason: "invalid_document" });
  }
  if (own?.["mode"] !== "on") return;
  if (country === "FR" && !Array.isArray(never)) throw new ApiError("invalid_request", WORDS.neverCategoriesMissing.en, { reason: "invalid_document" });
  await lockInvoiceSettings(trx, country); // a save of the invoice settings at the same moment waits, or is seen
  const row = await trx.selectFrom("invoice_settings").select(["vat_rate_pct", "line_rules"]).where("country", "=", country).executeTakeFirst();
  if (row && hasDelayRule({ vatRatePct: row.vat_rate_pct === null ? null : Number(row.vat_rate_pct), lineRules: (row.line_rules ?? {}) as VatSettings["lineRules"] })) return;
  throw new ApiError("invalid_request", WORDS.vatRuleMissing.en, { reason: "invalid_document" });
}

/**
 * v0.18.236 (contract.json#longRide.price.line): the invoice line "delay" of a longer ride needs its country's VAT rule.
 * While a zone of the country has the question on, a save of the invoice settings must not take that rule away (also not
 * the country's rate it uses). A rule that was not there before is not taken away.
 */
export async function checkDelayRuleKept(trx: Trx, country: string, now: VatSettings, next: VatSettings): Promise<void> {
  if (!hasDelayRule(now) || hasDelayRule(next)) return;
  const live = await trx.selectFrom("config_live").innerJoin("zones", "zones.zone_id", "config_live.zone_id").select(["zones.name", "config_live.document"]).where("config_live.doc", "=", "driver_app_config").where("zones.country", "=", country).orderBy("zones.zone_id").execute();
  const on = live.filter((z) => ((z.document as Doc | null)?.[KEY] as Doc | undefined)?.["mode"] === "on").map((z) => z.name);
  if (on.length === 0) return;
  throw new ApiError("invalid_request", `Keep the VAT rule for the line "Longer ride": the question for a much longer ride is on in ${on.join(", ")}. Switch it off there first.`, { reason: "invalid_request" });
}
