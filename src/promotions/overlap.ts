import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { groupMembers } from "./groupsAdapter.js";
import type { PromotionRow } from "./store.js";

/**
 * v0.18.213 draft (contract.json#promotions.onePerRider; owner HARD rule 2026-12-11, STRICT): a promotion may not be
 * STARTED when its riders are already in another promotion of the same country that has not ENDED (running, paused, or
 * started for a later date). The dates do not matter: a rider joins a new promotion only after his current one has
 * ended. A DRAFT may be saved meanwhile (owner's third answer): it enrols nobody and takes no slot. The start is
 * refused with 409 promotion_overlap, naming each other promotion and how many riders are in both (and
 * up to 20 of them), so the admin sees what to change.
 * - "everyone" overlaps every other promotion of the country that has not ended (riders: all of the other one's).
 * - picked riders / groups overlap by the riders they share now (a group's members as of its last recount).
 * Zones are not looked at: a rider rides in every zone of the country. The database rule (slots.ts) is the last guard
 * for what this check cannot see (a rider who joins a group later).
 */

export type Audience = Pick<PromotionRow, "country" | "audience" | "group_id" | "picked_rider_ids">;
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
  throw new ApiError("conflict", `A rider can be in one promotion at a time. These riders are already in: ${words}. Change the riders, or end that promotion first; the draft stays saved.`, {
    reason: "promotion_overlap",
    details: found.flatMap((o) => [`promotion:${o.promotionId}`, `name:${o.promotionId}:${o.name}`, `riders:${o.promotionId}:${o.riders}`, ...o.riderIds.map((id) => `rider:${o.promotionId}:${id}`)]),
  });
}

/**
 * THE GROUP-SIDE HOOK (a note for rider groups, contract 0.18.210, server PR #377; not called from this branch, where
 * the group tables do not exist). "Adding a rider to a group that would put him in two promotions is refused": when a
 * rider is about to become a MEMBER of `groupId` (an admin adds him, or a recount finds him), call this with the rider
 * ids, in the same transaction. It answers the riders who may NOT be added: the group is the audience of a promotion
 * that has not ended, and the rider holds an open slot of ANOTHER promotion of that country (he is in a promotion
 * already). Refuse those riders (409 promotion_overlap with the same details format) or leave them out of the recount.
 * Without the hook the rule still holds: such a rider becomes a member but is never enrolled in the group's promotion
 * while the other one holds him (slots.ts).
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
