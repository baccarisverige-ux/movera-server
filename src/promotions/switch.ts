import type { Executor } from "../db/db.js";
import { liveDocument, standardKey } from "../config/service.js";
import { badRequest } from "../http/errors.js";

/**
 * v0.18.213 draft (contract.json#promotions.setting; P5, owner country rule 2026-12-09): ONE normal setting,
 * CountryRules.promotions.enabled, saved in each country's settings document (the country standard of country_rules,
 * chosen with the admin top country selector). Default OFF in every country, and OFF until the accountant answers
 * there. OFF = today exactly: no discount, no hint, no enrolment, no voucher check. A zone's own value is ignored.
 */
export async function promotionsEnabled(ex: Executor, country: string | null | undefined): Promise<boolean> {
  if (!country) return false;
  const doc = await liveDocument<{ promotions?: { enabled?: unknown } }>(ex, "country_rules", standardKey(country));
  return doc?.document?.promotions?.enabled === true;
}

/** Save check of CountryRules.promotions (wired into config/service.ts checkDocument at b2): { enabled } only. */
export function checkPromotionsSetting(document: unknown): void {
  const set = (document as { promotions?: unknown } | null)?.promotions;
  if (set === undefined) return;
  const ok = typeof set === "object" && set !== null && !Array.isArray(set) && typeof (set as Record<string, unknown>)["enabled"] === "boolean" && Object.keys(set).every((k) => k === "enabled");
  if (!ok) throw badRequest("The promotions setting needs its on / off switch only.", "promotions_setting_invalid");
}
