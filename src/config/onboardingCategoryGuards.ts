import type { Executor, Trx } from "../db/db.js";
import { contract } from "../contract/contract.js";
import { ApiError, badRequest } from "../http/errors.js";
import { catalogRuleProblems, computedRules, loadCatalog } from "../drivers/categoryRules.js";
import { settingsFrom, type CategoryRule, type OnboardingSettings } from "../drivers/onboardingSettings.js";

/**
 * Contract v0.18.206 (contract.json#categoryRulesAny): the onboarding document checks that need the database. Kept out
 * of src/config/service.ts (Rule 25).
 */

const TERMINAL: readonly string[] = (contract as unknown as { tripStatus: { terminal: string[] } }).tripStatus.terminal;

/** ruleIds + publishRules.baseYear: refused on save and publish with 400 invalid_document, like the other onboarding problems. */
export async function checkOnboardingCatalog(ex: Executor, document: unknown): Promise<void> {
  const problems = catalogRuleProblems(document as OnboardingSettings, await loadCatalog(ex));
  if (problems.length > 0) throw badRequest(`The onboarding settings are not valid: ${problems.join("; ")}.`, "invalid_document");
}

/** Non-terminal trips (live trips and reservations) of each category, in the zones of the country. */
export async function tripsInUse(ex: Executor, country: string, categoryIds: readonly string[]): Promise<Map<string, number>> {
  if (categoryIds.length === 0) return new Map();
  const rows = await ex
    .selectFrom("trips")
    .innerJoin("zones", "zones.zone_id", "trips.zone_id")
    .select(["trips.category_id", (eb) => eb.fn.countAll<string>().as("n")])
    .where("zones.country", "=", country)
    .where("trips.category_id", "in", [...categoryIds])
    .where("trips.status", "not in", TERMINAL as string[])
    .groupBy("trips.category_id")
    .execute();
  return new Map(rows.map((r) => [r.category_id, Number(r.n)]));
}

/** The categories On in `before` and Off (or gone) in `after`, both computed. */
export function switchedOff(before: readonly CategoryRule[], after: readonly CategoryRule[]): string[] {
  const now = new Map(after.map((r) => [r.category, r.on]));
  return before.filter((r) => r.on && now.get(r.category) !== true).map((r) => r.category);
}

/**
 * publishRules.inUse: a publish that switches a category Off while trips of it are booked and not finished in the
 * country is refused, 409 invalid_transition, reason category_in_use, details "<category>:<count>". Built-in too.
 */
export async function checkCategoryInUse(trx: Trx, country: string, document: unknown): Promise<void> {
  const catalog = await loadCatalog(trx);
  const row = await trx.selectFrom("config_live").select("document").where("doc", "=", "onboarding").where("zone_id", "=", `standard-${country}`).executeTakeFirst();
  const live = settingsFrom(country, row?.document as OnboardingSettings | undefined);
  const next = document as OnboardingSettings;
  // keepArchived true on both sides: a stored row of an archived category that was On and is now Off (or left out)
  // still counts as switched Off, so booked rides of a category archived meanwhile are not missed. A custom row the
  // new document simply omits reads as Off (computed), so it counts as switched Off too.
  const off = switchedOff(computedRules(country, live.vehicles.categories, catalog, true), computedRules(country, next.vehicles?.categories ?? [], catalog, true));
  const counts = await tripsInUse(trx, country, off);
  const details = off.filter((c) => (counts.get(c) ?? 0) > 0).map((c) => `${c}:${counts.get(c)}`);
  if (details.length > 0) throw new ApiError("invalid_transition", "A category switched off still has booked rides in this country.", { reason: "category_in_use", details });
}

/** The admin read (GET /admin/config/onboarding): computed rows, stored rows of archived categories kept. */
export async function withAdminRules<T>(ex: Executor, document: T): Promise<T> {
  const d = document as unknown as OnboardingSettings | null;
  if (!d || typeof d !== "object" || !d.vehicles || !Array.isArray(d.vehicles.categories) || typeof d.country !== "string") return document;
  return { ...d, vehicles: { ...d.vehicles, categories: computedRules(d.country, d.vehicles.categories, await loadCatalog(ex), true) } } as unknown as T;
}
