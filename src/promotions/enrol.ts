import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import type { GroupMembership } from "./ports.js";
import { takeSlot } from "./slots.js";
import { promotionById, ridesTaken, type PromotionRow } from "./store.js";

/**
 * v0.18.213 draft (contract.json#promotions.enrolment; P10, Fable §2): a rider is enrolled when first qualifying while
 * the promotion runs, and stays enrolled until it ends or the rides are used, even after leaving the group. Only
 * enrolled riders get the discount and the Home cards. With max riders full, a qualifying rider waits; waiting riders
 * enter in the order they first matched (the group's first_matched_at, else the first qualifying time). Groups are read
 * through the GroupMembership port (Lane C job 1: membership NOW only, no history); a fixture stands in until b3.
 */

export type EnrolState = "enrolled" | "waiting" | "not_qualified";

export async function qualifies(groups: GroupMembership, p: PromotionRow, riderId: string): Promise<boolean> {
  if (p.audience === "everyone") return true;
  if (p.audience === "picked") return p.picked_rider_ids.includes(riderId);
  return p.group_id !== null && (await groups.isMember(riderId, p.group_id));
}

async function enrolmentOf(ex: Executor, promotionId: string, riderId: string): Promise<{ state: "enrolled" | "waiting" } | null> {
  const r = await sql<{ state: "enrolled" | "waiting" }>`SELECT state FROM promotion_enrolments WHERE promotion_id = ${promotionId} AND rider_id = ${riderId}`.execute(ex);
  return r.rows[0] ?? null;
}

/**
 * Contract fixture onePerRider handover_full_waits_there (Fable finding 2): a rider on the waiting list of another
 * promotion that has not ended (max riders full there) waits THERE; no other promotion takes him meanwhile.
 */
async function waitingElsewhere(ex: Executor, p: PromotionRow, riderId: string): Promise<boolean> {
  const r = await sql`
    SELECT 1 FROM promotion_enrolments e JOIN promotions o ON o.promotion_id = e.promotion_id
    WHERE e.rider_id = ${riderId} AND e.state = 'waiting' AND o.country = ${p.country} AND o.promotion_id <> ${p.promotion_id}
      AND o.status IN ('running', 'paused') LIMIT 1`.execute(ex);
  return r.rows.length > 0;
}

async function enrolledCount(ex: Executor, promotionId: string): Promise<number> {
  const r = await sql<{ n: string }>`SELECT count(*) AS n FROM promotion_enrolments WHERE promotion_id = ${promotionId} AND state = 'enrolled'`.execute(ex);
  return Number(r.rows[0]!.n);
}

/**
 * The rider's state for this promotion, enrolling (or putting on the waiting list) on the first qualifying look.
 * Takes the promotion row lock while it adds a row, so two riders never take the last place together.
 */
export async function ensureEnrolment(ex: Executor, groups: GroupMembership, p: PromotionRow, riderId: string, at: Date): Promise<EnrolState> {
  const known = await enrolmentOf(ex, p.promotion_id, riderId);
  if (known?.state === "enrolled") return "enrolled";
  if (!(await qualifies(groups, p, riderId))) return known === null ? "not_qualified" : "waiting";
  if (known?.state === "waiting") return "waiting";
  const locked = await promotionById(ex, p.promotion_id, true);
  if (locked === null) return "not_qualified";
  if (await waitingElsewhere(ex, p, riderId)) return "not_qualified";
  const since = p.audience === "group" && p.group_id !== null ? await groups.firstMatchedAt(riderId, p.group_id) : null;
  const full = locked.max_riders !== null && (await enrolledCount(ex, p.promotion_id)) >= locked.max_riders;
  // Owner HARD rule 2026-12-11 (slots.ts): never in two promotions at once. A rider another promotion holds is not
  // enrolled here (and gets nothing here) until that one ends.
  if (!full && !(await takeSlot(ex, p, riderId, at))) return "not_qualified";
  const state = full ? "waiting" : "enrolled";
  await sql`
    INSERT INTO promotion_enrolments (promotion_id, rider_id, state, matched_at, enrolled_at)
    VALUES (${p.promotion_id}, ${riderId}, ${state}, ${since ?? at}, ${full ? null : at})
    ON CONFLICT (promotion_id, rider_id) DO NOTHING`.execute(ex);
  return (await enrolmentOf(ex, p.promotion_id, riderId))?.state ?? "not_qualified";
}

/**
 * Recount ("Recount now", nightly, on start): waiting riders who still qualify enter in matched_at order while there is
 * room. Returns the riders who entered.
 */
export async function recount(ex: Executor, groups: GroupMembership, promotionId: string, at: Date): Promise<string[]> {
  const p = await promotionById(ex, promotionId, true);
  if (p === null || p.status !== "running") return [];
  const waiting = await sql<{ rider_id: string }>`
    SELECT rider_id FROM promotion_enrolments WHERE promotion_id = ${promotionId} AND state = 'waiting' ORDER BY matched_at, rider_id`.execute(ex);
  let room = p.max_riders === null ? Number.POSITIVE_INFINITY : p.max_riders - (await enrolledCount(ex, promotionId));
  const entered: string[] = [];
  for (const { rider_id } of waiting.rows) {
    if (room <= 0) break;
    if (!(await qualifies(groups, p, rider_id))) continue;
    if (!(await takeSlot(ex, p, rider_id, at))) continue;
    await sql`UPDATE promotion_enrolments SET state = 'enrolled', enrolled_at = ${at} WHERE promotion_id = ${promotionId} AND rider_id = ${rider_id}`.execute(ex);
    entered.push(rider_id);
    room -= 1;
  }
  return entered;
}

/** Enrolled and with rides left: the promotion can discount this rider's next ride. */
export async function canUse(ex: Executor, groups: GroupMembership, p: PromotionRow, riderId: string, at: Date): Promise<boolean> {
  if ((await ensureEnrolment(ex, groups, p, riderId, at)) !== "enrolled") return false;
  return (await ridesTaken(ex, p.promotion_id, riderId)) < p.rides_per_rider;
}
