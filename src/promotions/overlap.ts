import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { groupMembers } from "./groupsAdapter.js";
import type { PromotionRow } from "./store.js";

/**
 * v0.18.213 draft (contract.json#promotions.onePerRider; owner HARD rule 2026-12-11): a promotion may not be saved or
 * started when its riders are already in another promotion of the same country that is running, paused or started for
 * a later date ("scheduled") and whose dates overlap. Refused with 409 promotion_overlap, naming each other promotion
 * and how many riders are in both (and up to 20 of them), so the admin sees what to change.
 * - "everyone" overlaps every other promotion of the country with overlapping dates (riders: all of the other one's).
 * - picked riders / groups overlap by the riders they share now (a group's members as of its last recount).
 * Zones are not looked at: a rider rides in every zone of the country. The database rule (slots.ts) is the last guard
 * for what this check cannot see (a rider who joins a group later).
 */

export type Audience = Pick<PromotionRow, "country" | "audience" | "group_id" | "picked_rider_ids"> & { starts_at: Date; ends_at: Date };
export type Overlap = { promotionId: string; name: string; riders: number | "all"; riderIds: string[] };

const SAMPLE = 20;

async function ridersOf(ex: Executor, a: Pick<PromotionRow, "audience" | "group_id" | "picked_rider_ids">, cache: Map<string, string[]>): Promise<string[] | "all"> {
  if (a.audience === "everyone") return "all";
  if (a.audience === "picked") return a.picked_rider_ids;
  if (a.group_id === null) return [];
  if (!cache.has(a.group_id)) cache.set(a.group_id, await groupMembers(ex, a.group_id));
  return cache.get(a.group_id)!;
}

/** The other promotions of the country this one shares riders and dates with. */
export async function overlapsOf(ex: Executor, candidate: Audience, selfId: string | null): Promise<Overlap[]> {
  const others = await sql<PromotionRow>`
    SELECT * FROM promotions
    WHERE country = ${candidate.country} AND status IN ('running', 'paused') AND promotion_id <> ${selfId ?? ""}
      AND starts_at < ${candidate.ends_at} AND ${candidate.starts_at} < ends_at
    ORDER BY created_at, promotion_id`.execute(ex);
  const cache = new Map<string, string[]>();
  const mine = await ridersOf(ex, candidate, cache);
  const found: Overlap[] = [];
  for (const o of others.rows) {
    const theirs = await ridersOf(ex, o, cache);
    const name = o.names.en || o.names.sv || o.names.fr || o.promotion_id;
    // The same group on both: every member, also the ones it gets later.
    const sameGroup = candidate.audience === "group" && o.audience === "group" && candidate.group_id !== null && candidate.group_id === o.group_id;
    if (mine === "all" || theirs === "all") {
      const shared = mine === "all" ? theirs : mine;
      found.push({ promotionId: o.promotion_id, name, riders: shared === "all" ? "all" : shared.length, riderIds: shared === "all" ? [] : shared.slice(0, SAMPLE) });
      continue;
    }
    const set = new Set(theirs);
    const shared = mine.filter((id) => set.has(id));
    if (shared.length > 0 || sameGroup) found.push({ promotionId: o.promotion_id, name, riders: shared.length, riderIds: shared.slice(0, SAMPLE) });
  }
  return found;
}

/** 409 promotion_overlap when the promotion shares riders and dates with another one. */
export async function refuseOverlap(ex: Executor, candidate: Audience, selfId: string | null): Promise<void> {
  const found = await overlapsOf(ex, candidate, selfId);
  if (found.length === 0) return;
  const words = found.map((o) => `${o.name} (${o.riders === "all" ? "all its riders" : `${o.riders} rider${o.riders === 1 ? "" : "s"}`})`).join(", ");
  throw new ApiError("conflict", `A rider can be in one promotion at a time. These riders are already in: ${words}. Change the riders or the dates.`, {
    reason: "promotion_overlap",
    details: found.flatMap((o) => [`promotion:${o.promotionId}`, `name:${o.promotionId}:${o.name}`, `riders:${o.promotionId}:${o.riders}`, ...o.riderIds.map((id) => `rider:${o.promotionId}:${id}`)]),
  });
}
