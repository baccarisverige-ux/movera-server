import { sql } from "kysely";
import type { Trx } from "../db/db.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { auditPromotion, promoId } from "./audit.js";
import { usableCard } from "./cards.js";
import type { GroupMembership } from "./ports.js";
import { handOver } from "./handover.js";
import { requireMay } from "./roles.js";
import { releaseSlots } from "./slots.js";
import { promotionById, type Names, type PromotionRow } from "./store.js";
import { windowOf } from "./time.js";

/**
 * v0.18.213 draft (contract.json#promotions.admin; Fable §1 form steps 1-8, P7, P11-P14): create / change a promotion,
 * start, pause, end, change its budget. Fraud limits are REQUIRED on every promotion (cap per ride, rides per rider,
 * total budget); "everyone" without a budget is blocked; a promotion starts only with its name and rider text in the
 * three languages. Look: band BLACK, price tag GREEN #347F54 by default (owner 2026-12-22; was BLUE #2563EB). Home designs store only the media id of the
 * Home cards upload (no own upload). Every save, start, pause, end and budget change is audited.
 */

export const LOOK_DEFAULTS = { bandColour: "#000000", tagColour: "#347F54" } as const;
/** The default before 2026-12-22: an older admin page still sends it, so it needs no colour right either. */
const OLD_TAG_COLOUR = "#2563EB";
const HEX = /^#[0-9A-Fa-f]{6}$/;
const MEDIA_ID = /^[A-Za-z0-9_-]{1,64}$/;
const LANGS = ["sv", "en", "fr"] as const;

export type DesignInput = { mediaId: string; enabled?: boolean; descriptions?: Partial<Names> };

export type PromotionInput = {
  country: string;
  zoneIds?: string[];
  currency: string;
  timeZone: string;
  names: Partial<Names>;
  texts?: Partial<Names>;
  audience: "everyone" | "group" | "picked";
  groupId?: string | null;
  pickedRiderIds?: string[];
  percentOff: number;
  capMinor?: number | null;
  minFareMinor?: number;
  categoryIds?: string[];
  ridesPerRider?: number | null;
  budgetMinor?: number | null;
  maxRiders?: number | null;
  minDistanceMeters?: number;
  startsLocal: string;
  endsLocal: string;
  bandColour?: string;
  tagColour?: string;
  showOnHome?: boolean;
  designs?: DesignInput[];
  /** The Home tab card (cards.ts); a start needs one. */
  cardId?: string | null;
};

type Who = { subjectId: string; role?: string; perms?: readonly string[] };
const positive = (v: number | null | undefined): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

/** The save rules, first problem first (its reason is the API reason). */
export function promotionProblem(input: PromotionInput): string | null {
  if (input.audience === "everyone" && !positive(input.budgetMinor)) return "everyone_needs_budget";
  if (!positive(input.capMinor) || !positive(input.ridesPerRider) || !positive(input.budgetMinor)) return "fraud_limits_required";
  if (!Number.isInteger(input.percentOff) || input.percentOff < 1 || input.percentOff > 100) return "percent_invalid";
  if ((input.minFareMinor ?? 0) < 0 || (input.minDistanceMeters ?? 0) < 0 || (input.maxRiders != null && !positive(input.maxRiders))) return "limits_invalid";
  if (input.audience === "group" && !input.groupId) return "group_required";
  if (input.audience === "picked" && (input.pickedRiderIds ?? []).length === 0) return "riders_required";
  if (!LANGS.some((l) => (input.names[l] ?? "").trim() !== "")) return "name_required";
  for (const c of [input.bandColour, input.tagColour]) if (c !== undefined && !HEX.test(c)) return "colour_invalid";
  for (const d of input.designs ?? []) {
    const keys = Object.keys(d);
    if (!MEDIA_ID.test(d.mediaId ?? "") || keys.some((k) => !["mediaId", "enabled", "descriptions"].includes(k))) return "design_media_id_only";
  }
  return null;
}

/** Start needs name and rider text in sv, en and fr. */
export function languagesMissing(p: { names: Partial<Names>; texts: Partial<Names> }): string[] {
  return LANGS.filter((l) => (p.names[l] ?? "").trim() === "" || (p.texts[l] ?? "").trim() === "");
}

/** `now`: the promotion being edited. Its own colours, sent back or left out, need no colour right. */
export function checkRoles(who: Who, input: PromotionInput, now?: { band_colour: string; tag_colour: string }): void {
  requireMay(who, "draft");
  if (input.audience === "everyone") requireMay(who, "everyone");
  const free = (colour: string | undefined, ...allowed: Array<string | undefined>) => colour === undefined || allowed.some((c) => c?.toUpperCase() === colour.toUpperCase());
  const colours = !free(input.bandColour, LOOK_DEFAULTS.bandColour, now?.band_colour) || !free(input.tagColour, LOOK_DEFAULTS.tagColour, OLD_TAG_COLOUR, now?.tag_colour);
  if (colours) requireMay(who, "look");
}

async function writeDesigns(trx: Trx, promotionId: string, designs: DesignInput[], now: Date): Promise<void> {
  let position = 0;
  for (const d of designs) {
    await sql`
      INSERT INTO promotion_designs (design_id, promotion_id, media_id, enabled, position, descriptions, created_at)
      VALUES (${promoId("pds")}, ${promotionId}, ${d.mediaId}, ${d.enabled ?? true}, ${position++}, ${JSON.stringify(d.descriptions ?? {})}, ${now})`.execute(trx);
  }
}

export async function createPromotion(trx: Trx, who: Who, input: PromotionInput, now: Date): Promise<PromotionRow> {
  const problem = promotionProblem(input);
  if (problem !== null) throw badRequest(`The promotion cannot be saved: ${problem}.`, problem);
  checkRoles(who, input);
  if (input.cardId) await usableCard(trx, input.cardId);
  const { startsAt, endsAt } = await windowOf(trx, input.startsLocal, input.endsLocal, input.timeZone);
  const id = promoId("prm");
  await sql`
    INSERT INTO promotions (promotion_id, country, zone_ids, names, texts, audience, group_id, picked_rider_ids, percent_off, cap_minor, min_fare_minor,
      category_ids, rides_per_rider, budget_minor, max_riders, min_distance_meters, currency, time_zone, starts_local, ends_local, starts_at, ends_at,
      band_colour, tag_colour, show_on_home, card_id, created_by, created_at, updated_at)
    VALUES (${id}, ${input.country}, ${input.zoneIds ?? []}, ${JSON.stringify(input.names)}, ${JSON.stringify(input.texts ?? {})}, ${input.audience},
      ${input.groupId ?? null}, ${input.pickedRiderIds ?? []}, ${input.percentOff}, ${input.capMinor}, ${input.minFareMinor ?? 0}, ${input.categoryIds ?? []},
      ${input.ridesPerRider}, ${input.budgetMinor}, ${input.maxRiders ?? null}, ${input.minDistanceMeters ?? 0}, ${input.currency}, ${input.timeZone},
      ${input.startsLocal}, ${input.endsLocal}, ${startsAt}, ${endsAt}, ${input.bandColour ?? LOOK_DEFAULTS.bandColour}, ${input.tagColour ?? LOOK_DEFAULTS.tagColour},
      ${input.showOnHome ?? false}, ${input.cardId ?? null}, ${who.subjectId}, ${now}, ${now})`.execute(trx);
  await writeDesigns(trx, id, input.designs ?? [], now);
  await auditPromotion(trx, who.subjectId, "promotion.create", "promotion", id, { audience: input.audience, percentOff: input.percentOff, budgetMinor: input.budgetMinor });
  return (await promotionById(trx, id))!;
}

export async function lockedFor(trx: Trx, promotionId: string, expectedVersion: number): Promise<PromotionRow> {
  const p = await promotionById(trx, promotionId, true);
  if (p === null) throw notFound("No such promotion.", "promotion_not_found");
  if (p.version !== expectedVersion) throw new ApiError("version_mismatch", "The promotion changed; reload it.", { reason: "promotion_changed" });
  return p;
}

export type Command = "start" | "pause" | "end";

/**
 * start (draft or paused → running), pause (running → paused by an admin), end (→ ended, for good). A group promotion
 * marks its group in use while it is not ended (Lane C answers 409 group_in_use to rule edits / archiving) and asks
 * the group for a recount when it starts.
 */
export async function commandPromotion(trx: Trx, who: Who, groups: GroupMembership, promotionId: string, command: Command, expectedVersion: number, now: Date): Promise<PromotionRow> {
  requireMay(who, command);
  const p = await lockedFor(trx, promotionId, expectedVersion);
  if (p.status === "ended") throw new ApiError("conflict", "The promotion has ended.", { reason: "promotion_ended" });
  if (command === "start") {
    const missing = languagesMissing(p);
    if (missing.length > 0) throw badRequest(`Name and rider text are needed in ${missing.join(", ")} before the start.`, "three_languages_required");
    if (p.audience === "everyone") requireMay(who, "everyone");
    if (Number(p.paid_minor) + Number(p.held_minor) >= Number(p.budget_minor)) throw new ApiError("conflict", "The budget is used; raise it first.", { reason: "budget_used" });
  }
  const status = command === "start" ? "running" : command === "pause" ? "paused" : "ended";
  const reason = command === "pause" ? "admin" : null;
  await sql`UPDATE promotions SET status = ${status}, paused_reason = ${reason}, version = version + 1, updated_at = ${now} WHERE promotion_id = ${promotionId}`.execute(trx);
  await auditPromotion(trx, who.subjectId, `promotion.${command}`, "promotion", promotionId, { from: p.status, to: status });
  // Owner HARD rule 2026-12-11 (slots.ts, handover.ts): an ended promotion frees its riders, and each moves at once to
  // another running promotion he is in the audience of (the first batch here; the 5-minute job does the rest).
  if (command === "end") {
    await releaseSlots(trx, promotionId, now);
    await handOver(trx, now, 500, promotionId, groups);
  }
  if (p.audience === "group" && p.group_id !== null) {
    await groups.markUse(p.group_id, promotionId, p.names.en || p.names.sv || p.names.fr, command !== "end");
    if (command === "start") await groups.requestRecount(p.group_id);
  }
  return (await promotionById(trx, promotionId))!;
}

/** A senior admin changes the total budget; a budget at or under paid + held pauses the promotion (reason budget). */
export async function setBudget(trx: Trx, who: Who, promotionId: string, budgetMinor: number, expectedVersion: number, now: Date): Promise<PromotionRow> {
  requireMay(who, "budget");
  if (!positive(budgetMinor)) throw badRequest("The budget is a whole amount above 0.", "fraud_limits_required");
  const p = await lockedFor(trx, promotionId, expectedVersion);
  const used = Number(p.paid_minor) + Number(p.held_minor);
  const status = p.status === "running" && used >= budgetMinor ? "paused" : p.status === "paused" && p.paused_reason === "budget" && used < budgetMinor ? "running" : p.status;
  const reason = status === "paused" && p.status === "running" ? "budget" : status === "running" ? null : p.paused_reason;
  await sql`UPDATE promotions SET budget_minor = ${budgetMinor}, status = ${status}, paused_reason = ${reason}, version = version + 1, updated_at = ${now} WHERE promotion_id = ${promotionId}`.execute(trx);
  await auditPromotion(trx, who.subjectId, "promotion.budget", "promotion", promotionId, { from: Number(p.budget_minor), to: budgetMinor });
  return (await promotionById(trx, promotionId))!;
}
