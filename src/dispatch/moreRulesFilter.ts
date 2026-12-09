import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import { petsOptInOf } from "../accounts/phoneData.js";
import { moreProblems, onboardingSettingsOf } from "../drivers/onboardingSettings.js";
import { carFactsOf } from "../drivers/service.js";
import { HARD_REQUIRED_FEATURES, approvedFeatures, missingHardFeatures } from "../categories/newCategories.js";

/**
 * v0.18.206 (contract.json#categoryRulesAny.moreRules.checks.dispatch): with the country's vehicles.moreRulesOn true, a
 * driver is offered a trip of a category only while the car in use fits the category's extra fields (max age, doors,
 * body type, required features incl. the driver's pets opt-in). Off (the default in every country): nothing is dropped
 * and only one small query runs (which countries have the switch on).
 */
export async function driversFailingMoreRules(ex: Executor, rows: ReadonlyArray<{ driver_id: string; country: string | null; vehicle_id: string | null }>, categoryId: string, now: Date): Promise<Set<string>> {
  const out = await driversLackingHardFeatures(ex, rows, categoryId);
  if (rows.length === 0) return out;
  const onRows = await ex.selectFrom("config_live").select("zone_id").where("doc", "=", "onboarding").where("zone_id", "like", "standard-%")
    .where(sql<boolean>`(document -> 'vehicles' ->> 'moreRulesOn') = 'true'`).execute();
  const on = new Set(onRows.map((r) => r.zone_id.slice("standard-".length)));
  const affected = rows.filter((r) => r.country !== null && on.has(r.country));
  if (affected.length === 0) return out;
  const settings = await onboardingSettingsOf(ex, affected.map((r) => r.country));
  const vehicleIds = [...new Set(affected.map((r) => r.vehicle_id).filter((v): v is string => v !== null))];
  const cars = vehicleIds.length ? await ex.selectFrom("vehicles").select(["vehicle_id", "year", "seats", "fuel", "doors", "body_type", "features", "features_status"]).where("vehicle_id", "in", vehicleIds).execute() : [];
  const carOf = new Map(cars.map((c) => [c.vehicle_id, c]));
  const pets = await petsOptInOf(ex, affected.map((r) => r.driver_id));
  for (const r of affected) {
    const s = settings.get(r.country!);
    const rule = s?.vehicles.categories.find((x) => x.category === categoryId);
    if (s === undefined || rule === undefined || !rule.on) continue;
    const car = r.vehicle_id !== null ? carOf.get(r.vehicle_id) : undefined;
    // No car in use: the extra fields cannot be met when the row sets any of them.
    // NEW CATEGORIES (Fable I.3): car features count only after admin approval.
    const facts = car ? carFactsOf({ ...car, features: approvedFeatures(car) }, pets.has(r.driver_id)) : { year: 0, seats: 0, fuel: null, petsOptIn: pets.has(r.driver_id) };
    const problems = car ? moreProblems(facts, s, rule, now) : moreProblems({ ...facts, year: now.getUTCFullYear() }, s, rule, now);
    if (problems.length > 0) out.add(r.driver_id);
  }
  return out;
}

/**
 * NEW CATEGORIES (Rules plan/NEWCAT-STEPS-S1.md I.2): a trip of a category in HARD_REQUIRED_FEATURES (Wheelchair) is never
 * offered to a driver whose car in use lacks one of its APPROVED features, whatever the country's extra-rules switch and
 * whatever the car's stored categories (no fallback). No query for any other category.
 */
export async function driversLackingHardFeatures(ex: Executor, rows: ReadonlyArray<{ driver_id: string; vehicle_id: string | null }>, categoryId: string): Promise<Set<string>> {
  const out = new Set<string>();
  if (rows.length === 0 || HARD_REQUIRED_FEATURES[categoryId] === undefined) return out;
  const vehicleIds = [...new Set(rows.map((r) => r.vehicle_id).filter((v): v is string => v !== null))];
  const cars = vehicleIds.length ? await ex.selectFrom("vehicles").select(["vehicle_id", "features", "features_status"]).where("vehicle_id", "in", vehicleIds).execute() : [];
  const carOf = new Map(cars.map((c) => [c.vehicle_id, c]));
  for (const r of rows) {
    const car = r.vehicle_id !== null ? carOf.get(r.vehicle_id) : undefined;
    if (missingHardFeatures(categoryId, car).length > 0) out.add(r.driver_id);
  }
  return out;
}
