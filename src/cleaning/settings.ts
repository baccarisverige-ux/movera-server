import { contract } from "../contract/contract.js";
import type { Executor } from "../db/db.js";
import { liveDocument } from "../config/service.js";
import { CLEANING_FEE_MAX_MINOR } from "../config/pricingRules.js";

/**
 * v0.18.259 (contract.json#cleaningClaims.setting): per zone, in the zone's pricing document, PricingFees.cleaningClaims
 * { on, chargeOn, askWithinHours }. Absent (an older document) = the defaults: on false, chargeOn false, 24 hours.
 * Nothing changes until an admin switches a zone on.
 */
const DEFAULTS = (contract as unknown as { configDefaults: { cleaningClaimsOn: boolean; cleaningClaimsChargeOn: boolean; cleaningClaimAskHours: number } }).configDefaults;
export const CLEANING_DEFAULTS = { on: DEFAULTS.cleaningClaimsOn, chargeOn: DEFAULTS.cleaningClaimsChargeOn, askWithinHours: DEFAULTS.cleaningClaimAskHours } as const;
export const ASK_HOURS_RANGE = [1, 72] as const;
export type CleaningSettings = { on: boolean; chargeOn: boolean; askWithinHours: number };

/** contract.json#cleaningClaims.max: the highest amount asked or approved, by the trip's currency; undefined = none (TND). */
export function cleaningMaxMinor(currency: string): number | undefined {
  return CLEANING_FEE_MAX_MINOR[currency];
}

/**
 * Why a save or publish of this pricing document is refused for fees.cleaningClaims, else null: a value outside its type
 * or range (checked here, so the rule holds whatever contract copy the schema check reads), or on true in a currency
 * without a maximum (pricing.cleaningFeeMax: TND has none).
 */
export function cleaningClaimsProblem(document: unknown): string | null {
  const { currency, fees } = (document ?? {}) as { currency?: string; fees?: Record<string, unknown> };
  const raw = fees?.["cleaningClaims"];
  if (raw === undefined) return null;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "fees.cleaningClaims must be an object";
  const r = raw as Record<string, unknown>;
  const extra = Object.keys(r).filter((k) => !["on", "chargeOn", "askWithinHours"].includes(k));
  if (extra.length > 0) return `fees.cleaningClaims has unknown keys: ${extra.join(", ")}`;
  if (r["on"] !== undefined && typeof r["on"] !== "boolean") return "fees.cleaningClaims.on must be true or false";
  if (r["chargeOn"] !== undefined && typeof r["chargeOn"] !== "boolean") return "fees.cleaningClaims.chargeOn must be true or false";
  const hours = r["askWithinHours"];
  if (hours !== undefined && !(typeof hours === "number" && Number.isInteger(hours) && hours >= ASK_HOURS_RANGE[0] && hours <= ASK_HOURS_RANGE[1])) return "fees.cleaningClaims.askWithinHours must be a whole number from 1 to 72";
  if (r["on"] === true && (currency === undefined || cleaningMaxMinor(currency) === undefined)) return `fees.cleaningClaims.on: no highest cleaning fee was decided for ${currency ?? "this currency"}, so claims cannot be switched on`;
  return null;
}

/** The zone's live setting (its own pricing document, else its country standard), the defaults where absent. */
export async function cleaningSettingsOf(ex: Executor, zoneId: string): Promise<CleaningSettings> {
  const live = await liveDocument<{ fees?: { cleaningClaims?: Partial<CleaningSettings> } }>(ex, "pricing", zoneId);
  const s = live?.document?.fees?.cleaningClaims ?? {};
  return {
    on: typeof s.on === "boolean" ? s.on : CLEANING_DEFAULTS.on,
    chargeOn: typeof s.chargeOn === "boolean" ? s.chargeOn : CLEANING_DEFAULTS.chargeOn,
    askWithinHours: typeof s.askWithinHours === "number" ? s.askWithinHours : CLEANING_DEFAULTS.askWithinHours,
  };
}
