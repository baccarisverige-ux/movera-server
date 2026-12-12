import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import { groupMembers } from "./groupsAdapter.js";
import type { PromotionRow } from "./store.js";

/**
 * v0.18.213 draft (contract.json#promotions.onePerRider.warning; owner HARD rule 2026-12-11, final form): which other
 * promotions of the country hold riders of this one. NOTHING IS REFUSED for it: the promotion may be saved and started;
 * those riders stay on the other promotion and join this one when that one ends (handover.ts). The admin panel shows it
 * as a warning ("X riders are already in promotion A. They'll join this one when A ends.", GET
 * /admin/promotions/{promotionId}/held-riders).
 * - "everyone" shares riders with every other promotion of the country that has not ended (all of the other one's).
 * - picked riders / groups overlap by the riders they share now (a group's members as of its last recount).
 * - Only promotions OLDER than this one are listed (created before it; Fable finding 1): those are the ones that hold
 *   the shared riders (the oldest takes a rider, the same order as a quote and the handover). An older promotion is never
 *   told that a newer one holds its riders. A promotion not saved yet (no created_at) is newer than all.
 * Dates and zones are not looked at: a rider stays on his promotion until it ends. Up to 20 riders are listed.
 */

export type Audience = Pick<PromotionRow, "country" | "audience" | "group_id" | "picked_rider_ids"> & { created_at?: Date | null };
export type Overlap = { promotionId: string; name: string; riders: number | "all"; riderIds: string[] };

const SAMPLE = 20;

async function ridersOf(ex: Executor, a: Pick<PromotionRow, "audience" | "group_id" | "picked_rider_ids">, cache: Map<string, string[]>): Promise<string[] | "all"> {
  if (a.audience === "everyone") return "all";
  if (a.audience === "picked") return a.picked_rider_ids;
  if (a.group_id === null) return [];
  if (!cache.has(a.group_id)) cache.set(a.group_id, await groupMembers(ex, a.group_id));
  return cache.get(a.group_id)!;
}

/** The OLDER promotions of the country (running or paused) this one shares at least one rider with. Dates are not looked at. */
export async function overlapsOf(ex: Executor, candidate: Audience, selfId: string | null): Promise<Overlap[]> {
  const createdAt = candidate.created_at ?? null;
  const others = await sql<PromotionRow>`
    SELECT * FROM promotions
    WHERE country = ${candidate.country} AND status IN ('running', 'paused') AND promotion_id <> ${selfId ?? ""}
      AND (${createdAt}::timestamptz IS NULL OR created_at < ${createdAt} OR (created_at = ${createdAt} AND promotion_id < ${selfId ?? ""}))
    ORDER BY created_at, promotion_id`.execute(ex);
  const cache = new Map<string, string[]>();
  const mine = await ridersOf(ex, candidate, cache);
  const found: Overlap[] = [];
  for (const o of others.rows) {
    const theirs = await ridersOf(ex, o, cache);
    const name = o.names.en || o.names.sv || o.names.fr || o.promotion_id;
    let shared: string[] | "all";
    if (mine === "all" || theirs === "all") shared = mine === "all" ? theirs : mine;
    else {
      const set = new Set(theirs);
      shared = mine.filter((id) => set.has(id));
    }
    // Nobody in both (an empty picked list, a group with no members yet, or no common rider): no line, never "0 riders".
    if (shared !== "all" && shared.length === 0) continue;
    found.push({ promotionId: o.promotion_id, name, riders: shared === "all" ? "all" : shared.length, riderIds: shared === "all" ? [] : shared.slice(0, SAMPLE) });
  }
  return found;
}

/**
 * FOR RIDER GROUPS (contract 0.18.210, server PR #377; not called from this branch, where the group tables do not
 * exist). With the final rule NOTHING is refused on the group side either: a rider may always be added to a group. If
 * the group is the audience of a promotion that has not ended and another promotion holds the rider, he becomes a member
 * but stays on his promotion, and joins the group's promotion when his ends (handover.ts). This answers those riders,
 * for the same warning in the Groups screen ("X riders are already in promotion A. They'll join when A ends.").
 */
export async function ridersHeldByAnotherPromotion(ex: Executor, groupId: string, riderIds: readonly string[]): Promise<Array<{ riderId: string; promotionId: string; groupPromotionId: string }>> {
  if (riderIds.length === 0) return [];
  const r = await sql<{ rider_id: string; promotion_id: string; group_promotion_id: string }>`
    SELECT s.rider_id, s.promotion_id, g.promotion_id AS group_promotion_id
    FROM promotions g JOIN promotion_rider_slots s ON s.country = g.country AND s.released_at IS NULL AND s.promotion_id <> g.promotion_id
    WHERE g.audience = 'group' AND g.group_id = ${groupId} AND g.status IN ('running', 'paused') AND s.rider_id IN (${sql.join(riderIds)})
    ORDER BY s.rider_id, g.promotion_id`.execute(ex);
  return r.rows.map((x) => ({ riderId: x.rider_id, promotionId: x.promotion_id, groupPromotionId: x.group_promotion_id }));
}
