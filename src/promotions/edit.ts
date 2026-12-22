import { sql } from "kysely";
import type { Trx } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { checkRoles, lockedFor, promotionProblem, type DesignInput, type PromotionInput } from "./admin.js";
import { auditPromotion, promoId } from "./audit.js";
import { usableCard } from "./cards.js";
import { promotionById, type PromotionRow } from "./store.js";
import { windowOf } from "./time.js";

/**
 * v0.18.213 draft (contract.json#promotions.admin.edit): PUT /admin/promotions/{promotionId}.
 * - A draft: every field may change (the same save rules as a new promotion).
 * - Running or paused: riders already saw the offer and money is held on its rules, so only the words, the end, the look,
 *   the Home card and the Home designs may change (EDITABLE_LIVE); any other changed field is refused with 409 promotion_locked_field
 *   and the fields named. The budget has its own call (senior admin, audited apart).
 * - Ended: nothing (409 promotion_ended).
 * Home designs are never deleted (Rule 21: their views / taps are results): a design left out of the save is switched off.
 */

type Who = { subjectId: string; role?: string; perms?: readonly string[] };

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (list: readonly string[] | undefined) => [...(list ?? [])].sort();

/** The money and audience rules of a live promotion that an edit may not move (field → was, wanted). */
export function lockedChanges(p: PromotionRow, input: PromotionInput): string[] {
  const pairs: Array<[string, unknown, unknown]> = [
    ["country", p.country, input.country],
    ["zoneIds", sorted(p.zone_ids), sorted(input.zoneIds)],
    ["currency", p.currency, input.currency],
    ["timeZone", p.time_zone, input.timeZone],
    ["audience", p.audience, input.audience],
    ["groupId", p.group_id, input.groupId ?? null],
    ["pickedRiderIds", sorted(p.picked_rider_ids), sorted(input.pickedRiderIds)],
    ["percentOff", p.percent_off, input.percentOff],
    ["capMinor", Number(p.cap_minor), input.capMinor],
    ["minFareMinor", Number(p.min_fare_minor), input.minFareMinor ?? 0],
    ["categoryIds", sorted(p.category_ids), sorted(input.categoryIds)],
    ["ridesPerRider", p.rides_per_rider, input.ridesPerRider],
    ["budgetMinor", Number(p.budget_minor), input.budgetMinor],
    ["maxRiders", p.max_riders, input.maxRiders ?? null],
    ["minDistanceMeters", p.min_distance_meters, input.minDistanceMeters ?? 0],
    ["startsLocal", p.starts_local, input.startsLocal],
  ];
  return pairs.filter(([, was, wanted]) => !same(was, wanted)).map(([field]) => field);
}

async function saveDesigns(trx: Trx, promotionId: string, designs: DesignInput[], now: Date): Promise<void> {
  const known = await sql<{ design_id: string; media_id: string }>`SELECT design_id, media_id FROM promotion_designs WHERE promotion_id = ${promotionId}`.execute(trx);
  const byMedia = new Map(known.rows.map((d) => [d.media_id, d.design_id]));
  let position = 0;
  for (const d of designs) {
    const designId = byMedia.get(d.mediaId);
    byMedia.delete(d.mediaId);
    if (designId !== undefined) {
      await sql`UPDATE promotion_designs SET enabled = ${d.enabled ?? true}, position = ${position++}, descriptions = ${JSON.stringify(d.descriptions ?? {})} WHERE design_id = ${designId}`.execute(trx);
    } else {
      await sql`
        INSERT INTO promotion_designs (design_id, promotion_id, media_id, enabled, position, descriptions, created_at)
        VALUES (${promoId("pds")}, ${promotionId}, ${d.mediaId}, ${d.enabled ?? true}, ${position++}, ${JSON.stringify(d.descriptions ?? {})}, ${now})`.execute(trx);
    }
  }
  // Left out of the save: kept (its counters are results), switched off, after the others.
  for (const designId of byMedia.values()) await sql`UPDATE promotion_designs SET enabled = false, position = ${position++} WHERE design_id = ${designId}`.execute(trx);
}

export async function updatePromotion(trx: Trx, who: Who, promotionId: string, input: PromotionInput, expectedVersion: number, now: Date): Promise<PromotionRow> {
  const problem = promotionProblem(input);
  if (problem !== null) throw badRequest(`The promotion cannot be saved: ${problem}.`, problem);
  // The colours are judged against the promotion's own (below); the rest of the rights first, before anything is read.
  checkRoles(who, { ...input, bandColour: undefined, tagColour: undefined });
  const p = await lockedFor(trx, promotionId, expectedVersion);
  checkRoles(who, input, p);
  if (p.status === "ended") throw new ApiError("conflict", "The promotion has ended.", { reason: "promotion_ended" });
  if (p.status !== "draft") {
    const locked = lockedChanges(p, input);
    if (locked.length > 0) {
      throw new ApiError("conflict", `These cannot change once a promotion has started: ${locked.join(", ")}.`, { reason: "promotion_locked_field", details: locked.map((f) => `field:${f}`) });
    }
  }
  // A card already on the promotion may stay even when it was archived since; a new one must be in the library.
  if (input.cardId && input.cardId !== p.card_id) await usableCard(trx, input.cardId);
  if (p.status !== "draft" && !input.cardId) throw badRequest("A started promotion keeps a Home card.", "card_required");
  const { startsAt, endsAt } = await windowOf(trx, input.startsLocal, input.endsLocal, input.timeZone);
  if (p.status !== "draft" && endsAt.getTime() <= now.getTime()) throw badRequest("The new end is in the past; use End instead.", "promotion_dates_invalid");
  await sql`
    UPDATE promotions SET country = ${input.country}, zone_ids = ${input.zoneIds ?? []}, names = ${JSON.stringify(input.names)}, texts = ${JSON.stringify(input.texts ?? {})},
      audience = ${input.audience}, group_id = ${input.groupId ?? null}, picked_rider_ids = ${input.pickedRiderIds ?? []}, percent_off = ${input.percentOff},
      cap_minor = ${input.capMinor}, min_fare_minor = ${input.minFareMinor ?? 0}, category_ids = ${input.categoryIds ?? []}, rides_per_rider = ${input.ridesPerRider},
      budget_minor = ${input.budgetMinor}, max_riders = ${input.maxRiders ?? null}, min_distance_meters = ${input.minDistanceMeters ?? 0}, currency = ${input.currency},
      time_zone = ${input.timeZone}, starts_local = ${input.startsLocal}, ends_local = ${input.endsLocal}, starts_at = ${startsAt}, ends_at = ${endsAt},
      band_colour = ${input.bandColour ?? p.band_colour}, tag_colour = ${input.tagColour ?? p.tag_colour}, show_on_home = ${input.showOnHome ?? false}, card_id = ${input.cardId ?? null},
      version = version + 1, updated_at = ${now}
    WHERE promotion_id = ${promotionId}`.execute(trx);
  if (input.designs !== undefined) await saveDesigns(trx, promotionId, input.designs, now);
  await auditPromotion(trx, who.subjectId, "promotion.update", "promotion", promotionId, { status: p.status, version: p.version + 1 });
  return (await promotionById(trx, promotionId))!;
}
