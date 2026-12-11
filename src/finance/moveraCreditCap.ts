import { contract } from "../contract/contract.js";

/**
 * v0.18.209 owner D6 (contract.json#moveraCredit.weeklyCap / pairs): the settings CountryRules.moveraCredit
 * .weeklyCapPerDriver and .pairTripsPerWeek, their contract defaults and ranges. No database here (the settings service
 * checks a document with it).
 */
type MoneyIn = { amountMinor?: unknown; currency?: unknown };
type CapSpec = { defaults: Record<string, { amountMinor: number; currency: string }>; ranges: Record<string, { minMinor: number; maxMinor: number }> };
const SPEC = (contract as unknown as { moveraCredit: { weeklyCap: CapSpec; pairs: { default: number; min: number; max: number } } }).moveraCredit;
export const CAP = SPEC.weeklyCap;
export const PAIRS = SPEC.pairs;

/**
 * Owner D6 (contract.json#moveraCredit.weeklyCap.setting): a country's weekly cap per driver, in minor units. A value
 * never set = the contract default (SE 1 000 kr, FR 100 EUR, TN 100 DT; a country without one: no cap); null = no cap;
 * 0 = no Movera credit at all; a stored value in another currency or out of the range reads as the default.
 */
export function weeklyCapOf(country: string, stored: unknown): number | null {
  const preset = CAP.defaults[country]?.amountMinor ?? null;
  if (stored === null) return null;
  if (stored === undefined || capProblem(country, CAP.defaults[country]?.currency, stored) !== null) return preset;
  return Number((stored as MoneyIn).amountMinor);
}

/** Why a weeklyCapPerDriver value is refused (400 invalid_credit_cap), or null. `currency` = the country's. */
export function capProblem(country: string, currency: string | undefined, value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const v = value as MoneyIn;
  if (typeof v !== "object" || !Number.isSafeInteger(v.amountMinor) || typeof v.currency !== "string") return "weeklyCapPerDriver must be an amount or null";
  if (currency !== undefined && v.currency !== currency) return `weeklyCapPerDriver must be in ${currency}`;
  const range = CAP.ranges[country] ?? { minMinor: 0, maxMinor: Number.MAX_SAFE_INTEGER };
  if ((v.amountMinor as number) < range.minMinor || (v.amountMinor as number) > range.maxMinor) return `weeklyCapPerDriver must be between ${range.minMinor} and ${range.maxMinor} (minor units)`;
  return null;
}

/** CountryRules.moveraCredit.pairTripsPerWeek with the default (5; a stored value out of 2-50 reads as the default). */
export const pairTripsOf = (stored: unknown): number => (Number.isInteger(stored) && (stored as number) >= PAIRS.min && (stored as number) <= PAIRS.max ? (stored as number) : PAIRS.default);

