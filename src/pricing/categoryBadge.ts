import { z } from "zod";
import { audit } from "../admin/audit.js";
import { contract } from "../contract/contract.js";
import type { Executor, Trx } from "../db/db.js";
import { liveDocument } from "../config/service.js";
import { badRequest } from "../http/errors.js";

/**
 * v0.18.208 (contract.json#categoryBadge, Rules plan/JOB1-STEPS-S1.md S-2): one small coloured badge per ride category.
 * Validation of PUT /admin/categories/{categoryId}/badge, its audit row, and the zone switch that lets GET /rider/config
 * carry it (pricing.category.badge.serve = PricingDocument.categoryBadge.serve, default off).
 */

type Lang = "sv" | "en" | "fr";
export type CategoryBadge = { on: boolean; always: boolean; preset?: string; text: Record<Lang, string>; colour: string };

const SPEC = (contract as unknown as {
  categoryBadge: { readyList: Record<string, Record<Lang, string>>; maxChars: number; minChars: number; hex: { pattern: string } };
  configDefaults: { categoryBadge: { serve: boolean } };
});
export const READY_LIST = SPEC.categoryBadge.readyList;
const MAX = SPEC.categoryBadge.maxChars;
const MIN = SPEC.categoryBadge.minChars;
const HEX = new RegExp(SPEC.categoryBadge.hex.pattern);
const SERVE_DEFAULT = SPEC.configDefaults.categoryBadge.serve;

/** 1-24 code points after trimming. */
const Word = z.string().transform((s) => s.trim()).refine((s) => [...s].length >= MIN && [...s].length <= MAX);
const TextBody = z.object({ sv: Word, en: Word, fr: Word }).strict();
const Body = z
  .object({ on: z.boolean(), always: z.boolean(), preset: z.string().optional(), text: z.unknown().optional(), colour: z.unknown() })
  .strict();

/** The stored badge from a CategoryBadgeInput, or the 400 reason (invalid_colour / invalid_badge_text). */
export function badgeInput(body: unknown): { badge: CategoryBadge; freeText: boolean; reason?: undefined } | { reason: "invalid_colour" | "invalid_badge_text"; badge?: undefined } {
  const parsed = Body.safeParse(body);
  if (!parsed.success) return { reason: "invalid_badge_text" };
  const { on, always, preset, text, colour } = parsed.data;
  if (typeof colour !== "string" || !HEX.test(colour)) return { reason: "invalid_colour" };
  if (preset !== undefined && !Object.hasOwn(READY_LIST, preset)) return { reason: "invalid_badge_text" };
  let words: Record<Lang, string>;
  if (text !== undefined) {
    const t = TextBody.safeParse(text);
    if (!t.success) return { reason: "invalid_badge_text" };
    words = t.data;
  } else if (preset !== undefined) {
    const ready = READY_LIST[preset]!;
    words = { sv: ready.sv, en: ready.en, fr: ready.fr };
  } else return { reason: "invalid_badge_text" };
  return { badge: { on, always, ...(preset !== undefined ? { preset } : {}), text: words, colour: colour.toUpperCase() }, freeText: text !== undefined };
}

/** Saves the badge (the caller holds the category row lock) with one audit row: before, after, freeText, admin, time. */
export async function saveBadge(trx: Trx, categoryId: string, before: unknown, body: unknown, adminId: string, now: Date): Promise<void> {
  const out = badgeInput(body);
  if (out.reason !== undefined) {
    throw badRequest(out.reason === "invalid_colour" ? "The colour must be #RRGGBB." : "Give the badge word in sv, en and fr (1-24 characters), or a ready word.", out.reason);
  }
  await trx.updateTable("categories").set({ badge: JSON.stringify(out.badge), updated_at: now }).where("category_id", "=", categoryId).execute();
  await audit(trx, { adminId, action: "category.badge.edit", targetType: "category", targetId: categoryId, detail: { before: before ?? null, after: out.badge, freeText: out.freeText }, at: now });
}

/** pricing.category.badge.serve for the zone (its pricing document; absent = configDefaults, off). */
export async function badgeServeOn(ex: Executor, zoneId: string): Promise<boolean> {
  const live = await liveDocument<{ categoryBadge?: { serve?: unknown } }>(ex, "pricing", zoneId);
  const serve = live?.document.categoryBadge?.serve;
  return typeof serve === "boolean" ? serve : SERVE_DEFAULT;
}
