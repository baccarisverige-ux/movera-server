import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticateAdmin } from "../auth/guard.js";
import type { Db, Executor } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { CATEGORY_SEED, givableIds, loadCatalog, withComputedRules } from "../drivers/categoryRules.js";
import { EXTRA_CATEGORIES, categoryProblem, onboardingSettings, publishedOnboarding, type CategoryRule, type Fuel, type OnboardingSettings } from "../drivers/onboardingSettings.js";
import { switchedOff, tripsInUse } from "../config/onboardingCategoryGuards.js";
import { carFactsOf } from "../drivers/service.js";
import { petsOptInOf } from "../accounts/phoneData.js";

/**
 * Contract v0.18.206 (contract.json#categoryRulesAny): the read-only admin reads (settings.read, no writes) and the
 * archive guard of a catalog category.
 *
 * - GET /admin/config/onboarding/rules-impact?country: what publishing the country's draft would do (rulesImpact).
 * - GET /admin/category-audit: per country, seed rows missing, unknown ids on cars / drivers, zones On with a zero price.
 */

export type CategoryAuditDeps = { db: Db; jwtSecret: string; clock?: () => Date };

/** categoryRulesAny.audit: a category enabled in a zone's pricing with base, perKm, perMin and minimum all 0. */
export function zeroPrice(c: Record<string, unknown> | undefined): boolean {
  if (!c || c["enabled"] !== true) return false;
  return ["base", "perKm", "perMin", "minimum"].every((k) => amountMinor(c[k]) === 0);
}

/** A CategoryPricing money field (Money { amountMinor, currency }); a missing field or a plain 0 counts as 0. */
function amountMinor(v: unknown): number {
  if (v === undefined || v === null) return 0;
  if (typeof v === "number") return v;
  const minor = (v as { amountMinor?: unknown }).amountMinor;
  return typeof minor === "number" ? minor : Number.NaN;
}

/** Approved cars of a country (the fleet's country, else the driver's) with the drivers who have them picked. */
async function approvedCars(ex: Executor, country: string) {
  const cars = await ex
    .selectFrom("vehicles")
    .leftJoin("fleets", "fleets.fleet_id", "vehicles.fleet_id")
    .leftJoin("drivers as owner", "owner.driver_id", "vehicles.driver_id")
    .select(["vehicles.vehicle_id", "vehicles.year", "vehicles.seats", "vehicles.fuel", "vehicles.doors", "vehicles.body_type", "vehicles.features", "vehicles.driver_id"])
    .where("vehicles.status", "=", "approved")
    .where((eb) => eb.or([eb("fleets.country", "=", country), eb.and([eb("vehicles.fleet_id", "is", null), eb("owner.country", "=", country)])]))
    .execute();
  const ids = cars.map((c) => c.vehicle_id);
  const drivers = ids.length ? await ex.selectFrom("drivers").select(["driver_id", "vehicle_id", "category_ids"]).where("vehicle_id", "in", ids).execute() : [];
  return { cars, drivers };
}

/** categoryRulesAny.rulesImpact: one entry per category whose computed rule differs between the live document and the draft. */
export async function rulesImpact(ex: Executor, country: string) {
  const draft = await ex.selectFrom("config_drafts").select("document").where("doc", "=", "onboarding").where("zone_id", "=", `standard-${country}`).executeTakeFirst();
  if (draft === undefined) return { country, categories: [] };
  const catalog = await loadCatalog(ex);
  const live = await onboardingSettings(ex, country);
  const next = withComputedRules({ ...(draft.document as OnboardingSettings), country }, catalog);
  const before = new Map(live.vehicles.categories.map((r) => [r.category, r]));
  const after = new Map(next.vehicles.categories.map((r) => [r.category, r]));
  // v0.18.206 (categoryRulesAny.moreRules.switch): switching moreRulesOn changes every row that sets one of the four extra fields.
  const switchMoved = (live.vehicles.moreRulesOn === true) !== (next.vehicles.moreRulesOn === true);
  const hasMore = (r: CategoryRule | undefined) => r !== undefined && (r.maxAgeYears !== undefined || r.minDoors !== undefined || (r.bodyTypes?.length ?? 0) > 0 || (r.requiredFeatures?.length ?? 0) > 0);
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((c) => JSON.stringify(before.get(c) ?? null) !== JSON.stringify(after.get(c) ?? null) || (switchMoved && (hasMore(before.get(c)) || hasMore(after.get(c)))));
  if (changed.length === 0) return { country, categories: [] };
  const { cars, drivers } = await approvedCars(ex, country);
  const off = switchedOff(live.vehicles.categories, next.vehicles.categories);
  const trips = await tripsInUse(ex, country, off);
  // v0.18.206 (categoryRulesAny.moreRules): the pets opt-in of the cars' drivers, read only when the live or draft switch is on.
  const pets = live.vehicles.moreRulesOn === true || next.vehicles.moreRulesOn === true ? await petsOptInOf(ex, cars.map((v) => v.driver_id).filter((d): d is string => d !== null)) : new Set<string>();
  const categories = changed.map((categoryId) => {
    const lost = cars.filter((v) => {
      const car = carFactsOf({ ...v, fuel: (v.fuel ?? null) as Fuel | null }, v.driver_id !== null && pets.has(v.driver_id));
      return categoryProblem(car, live, categoryId) === null && categoryProblem(car, next, categoryId) !== null;
    });
    const lostIds = new Set(lost.map((v) => v.vehicle_id));
    const driversLost = drivers.filter((d) => d.vehicle_id !== null && lostIds.has(d.vehicle_id) && d.category_ids.includes(categoryId)).length;
    return { categoryId, carsNoLongerFit: lost.length, driversNoLongerFit: driversLost, tripsInUse: trips.get(categoryId) ?? 0 };
  });
  return { country, categories };
}

/** categoryRulesAny.audit: read only. */
export async function categoryAudit(ex: Executor, now: Date) {
  const catalog = await loadCatalog(ex);
  const known = givableIds(catalog);
  const published = await publishedOnboarding(ex);
  const zones = await ex.selectFrom("zones").select(["zone_id", "country"]).orderBy("zone_id").execute();
  const countries = [...new Set([...zones.map((z) => z.country), ...published.keys()])].filter(Boolean).sort();
  const pricing = await ex.selectFrom("config_live").select(["zone_id", "document"]).where("doc", "=", "pricing").execute();
  const pricingOf = new Map(pricing.map((p) => [p.zone_id, p.document as { categories?: Record<string, Record<string, unknown>> }]));
  const out = [];
  for (const country of countries) {
    const doc = published.get(country);
    const stored = new Set((doc?.vehicles?.categories ?? []).map((r) => r.category));
    const missingSeedRows = doc ? CATEGORY_SEED.filter((c) => !EXTRA_CATEGORIES.includes(c) && !stored.has(c)) : [];
    const cars = await ex
      .selectFrom("vehicles")
      .leftJoin("fleets", "fleets.fleet_id", "vehicles.fleet_id")
      .leftJoin("drivers as owner", "owner.driver_id", "vehicles.driver_id")
      .select(["vehicles.category_ids"])
      .where((eb) => eb.or([eb("fleets.country", "=", country), eb.and([eb("vehicles.fleet_id", "is", null), eb("owner.country", "=", country)])]))
      .execute();
    const people = await ex.selectFrom("drivers").select("category_ids").where("country", "=", country).execute();
    const counts = new Map<string, { cars: number; drivers: number }>();
    const add = (ids: string[], key: "cars" | "drivers") => {
      for (const id of new Set(ids)) if (!known.has(id)) counts.set(id, { cars: 0, drivers: 0, ...counts.get(id), [key]: (counts.get(id)?.[key] ?? 0) + 1 });
    };
    for (const c of cars) add(c.category_ids, "cars");
    for (const d of people) add(d.category_ids, "drivers");
    const unknownIds = [...counts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([categoryId, n]) => ({ categoryId, cars: n.cars, drivers: n.drivers }));
    const zonesOnWithoutPrice = zones
      .filter((z) => z.country === country)
      .flatMap((z) => Object.entries(pricingOf.get(z.zone_id)?.categories ?? {}).filter(([, c]) => zeroPrice(c)).map(([categoryId]) => ({ zoneId: z.zone_id, categoryId })));
    out.push({ country, missingSeedRows, unknownIds, zonesOnWithoutPrice });
  }
  return { generatedAt: now.toISOString(), countries: out };
}

/**
 * categoryRulesAny.archive: archive only when the category's rule is Off in every country. The COMPUTED rows count
 * (onboardingSettings): a built-in category of a country on the defaults is On; a custom category with no row is Off.
 * Countries = those with zones or a published onboarding document. 409 category_rules_on, details "country:<CC>".
 */
export async function checkRulesOff(ex: Executor, categoryId: string, label: string): Promise<void> {
  const published = await publishedOnboarding(ex);
  const zones = await ex.selectFrom("zones").select("country").distinct().execute();
  const countries = [...new Set([...zones.map((z) => z.country), ...published.keys()])].filter(Boolean).sort();
  const on: string[] = [];
  for (const country of countries) {
    if ((await onboardingSettings(ex, country)).vehicles.categories.some((r) => r.category === categoryId && r.on)) on.push(country);
  }
  if (on.length > 0) throw new ApiError("invalid_transition", `${label} is still On for cars in ${on.join(", ")}. Switch it Off in Onboarding settings first.`, { reason: "category_rules_on", details: on.map((c) => `country:${c}`) });
}

export async function categoryAuditRoutes(app: FastifyInstance, deps: CategoryAuditDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  app.get(`${API_PREFIX}/admin/config/onboarding/rules-impact`, async (request) => {
    await authenticateAdmin(request, guard, "settings.read");
    const { country } = parseBody(z.object({ country: z.string().regex(/^[A-Z]{2}$/) }), request.query);
    return rulesImpact(deps.db, country);
  });
  app.get(`${API_PREFIX}/admin/category-audit`, async (request) => {
    await authenticateAdmin(request, guard, "settings.read");
    return categoryAudit(deps.db, now());
  });
}
