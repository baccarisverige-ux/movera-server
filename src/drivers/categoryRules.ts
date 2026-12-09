import type { Executor } from "../db/db.js";
import { contract } from "../contract/contract.js";
import { NEW_ROW_DEFAULTS } from "../categories/newCategories.js";
import { EXTRA_CATEGORIES, defaultSettings, type CategoryRule, type Fuel, type OnboardingSettings } from "./onboardingSettings.js";

/**
 * Contract v0.18.206 (contract.json#categoryRulesAny, CATEGORY-RULES-ANY job 1): any category of the admin catalog
 * (the categories table, GET /admin/categories) can have a car rule in the per-country onboarding document. The rows
 * are computed on read: nothing is written into drafts or published documents.
 *
 * - a missing SEED ride category reads as the country's contract default rule;
 * - a missing NON-seed catalog category reads as Off (base year of the built-in categories, catalog seats, all fuels);
 * - stored rows of archived categories are kept for the admin read only.
 */

export const CATEGORY_SEED: readonly string[] = (contract as unknown as { categories: { seed: string[] } }).categories.seed;
// Read from the contract here (not from onboardingSettings.ts, which imports this file).
const RULES = (contract as unknown as { driverOnboarding: { settings: { fuels: Fuel[]; limits: { minYear: [number, number]; minSeats: [number, number] } } } }).driverOnboarding.settings;
const ALL_FUELS = RULES.fuels;
const [MIN_YEAR] = RULES.limits.minYear;
const [SEATS_MIN, SEATS_MAX] = RULES.limits.minSeats;

export type CatalogEntry = { id: string; builtIn: boolean; seats: number; archived: boolean };

/** The admin catalog in its order (sort, id). A seed id missing from the table still counts as a built-in category. */
export async function loadCatalog(ex: Executor): Promise<CatalogEntry[]> {
  const rows = await ex.selectFrom("categories").select(["category_id", "built_in", "seats", "archived_at", "sort"]).orderBy("sort").orderBy("category_id").execute();
  const out: CatalogEntry[] = rows.map((r) => ({ id: r.category_id, builtIn: r.built_in, seats: r.seats, archived: r.archived_at !== null }));
  for (const id of CATEGORY_SEED) if (!out.some((c) => c.id === id)) out.push({ id, builtIn: true, seats: 4, archived: false });
  return out;
}

const isSeedRide = (id: string) => CATEGORY_SEED.includes(id) && !EXTRA_CATEGORIES.includes(id);

/** categoryRulesAny.baseYearBuiltIn: the smallest minYear of the seed ride categories that are on; null = none on. */
export function baseYearBuiltIn(rows: readonly CategoryRule[]): number | null {
  const years = rows.filter((r) => r.on && isSeedRide(r.category)).map((r) => r.minYear);
  return years.length === 0 ? null : Math.min(...years);
}

const defaultRows = (country: string): CategoryRule[] => defaultSettings(country).vehicles.categories;

/**
 * The Off row of a non-seed catalog category with no stored row. NEW CATEGORIES (migration 0165, NEW_ROW_DEFAULTS):
 * Premium Electric starts at Premium's oldest year with electric only; Wheelchair lists the wheelchair features.
 */
function offRow(c: CatalogEntry, base: number, rowOf: (id: string) => CategoryRule | undefined): CategoryRule {
  const extra = NEW_ROW_DEFAULTS[c.id];
  const from = extra?.minYearFrom !== undefined ? rowOf(extra.minYearFrom) : undefined;
  return {
    category: c.id,
    on: false,
    minYear: Math.max(base, from?.minYear ?? base),
    minSeats: Math.min(SEATS_MAX, Math.max(SEATS_MIN, c.seats)),
    fuels: extra?.fuels !== undefined ? (extra.fuels as Fuel[]) : [...ALL_FUELS],
    ...(extra?.requiredFeatures !== undefined ? { requiredFeatures: [...extra.requiredFeatures] } : {}),
  };
}

/**
 * The rows of a country's document, one per ride category of the catalog that is not archived (catalog order), then
 * (keepArchived only, the admin read) the stored rows of archived or unknown ids. Stored extra rows are kept as stored.
 */
export function computedRules(country: string, stored: readonly CategoryRule[], catalog: readonly CatalogEntry[], keepArchived: boolean): CategoryRule[] {
  const byId = new Map(stored.map((r) => [r.category, r]));
  const defaults = new Map(defaultRows(country).map((r) => [r.category, r]));
  const live = catalog.filter((c) => !c.archived && !EXTRA_CATEGORIES.includes(c.id));
  const seedRows = live.filter((c) => isSeedRide(c.id)).map((c) => byId.get(c.id) ?? defaults.get(c.id)).filter((r): r is CategoryRule => r !== undefined);
  const base = baseYearBuiltIn(seedRows) ?? MIN_YEAR;
  const out: CategoryRule[] = [];
  for (const c of live) {
    const row = byId.get(c.id) ?? (isSeedRide(c.id) ? defaults.get(c.id) : undefined);
    out.push(row ? structuredClone(row) : offRow(c, base, (id) => byId.get(id) ?? defaults.get(id)));
  }
  const shown = new Set(out.map((r) => r.category));
  for (const r of stored) {
    if (shown.has(r.category)) continue;
    if (EXTRA_CATEGORIES.includes(r.category) || keepArchived) out.push(structuredClone(r));
    shown.add(r.category);
  }
  return out;
}

/** The settings with computed rows (keepArchived: the admin read; else what the server checks and the driver reads). */
export function withComputedRules<T extends Pick<OnboardingSettings, "country" | "vehicles">>(settings: T, catalog: readonly CatalogEntry[], keepArchived = false): T {
  if (!settings?.vehicles || !Array.isArray(settings.vehicles.categories)) return settings;
  return { ...settings, vehicles: { ...settings.vehicles, categories: computedRules(settings.country, settings.vehicles.categories, catalog, keepArchived) } };
}

/** The ids a car or driver may hold: catalog ids not archived, and the extras. */
export function givableIds(catalog: readonly CatalogEntry[]): Set<string> {
  return new Set([...catalog.filter((c) => !c.archived).map((c) => c.id), ...EXTRA_CATEGORIES]);
}

/**
 * categoryRulesAny.ruleIds + publishRules.baseYear: problems of the rows of a document the admin saves or publishes.
 * Any catalog id (archived included) or an extra may have a row; an On non-seed row may not be older than the base year
 * of the built-in categories (missing seed rows count with their default).
 */
export function catalogRuleProblems(document: Pick<OnboardingSettings, "country" | "vehicles">, catalog: readonly CatalogEntry[]): string[] {
  const rows = document?.vehicles?.categories;
  if (!Array.isArray(rows)) return [];
  const known = new Set([...catalog.map((c) => c.id), ...EXTRA_CATEGORIES]);
  const problems: string[] = [];
  for (const r of rows) if (!known.has(r.category)) problems.push(`vehicles.categories: unknown category ${r.category}`);
  const base = baseYearBuiltIn(computedRules(document.country, rows, catalog, false));
  if (base !== null) {
    for (const r of rows) {
      if (r.on && !CATEGORY_SEED.includes(r.category) && known.has(r.category) && r.minYear < base) problems.push(`vehicles.${r.category}: the year cannot be older than ${base}`);
    }
  }
  return problems;
}
