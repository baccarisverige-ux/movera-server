import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import { ensureEnrolment } from "./enrol.js";
import { sqlGroups } from "./groupsAdapter.js";
import type { GroupMembership } from "./ports.js";
import { promotionById, ridesUsedUp, type PromotionRow } from "./store.js";

/**
 * v0.18.213 draft (contract.json#promotions.onePerRider.handover; owner 2026-12-11, final form): when a promotion ENDS,
 * each rider it held moves AUTOMATICALLY to another promotion, if that one is running then (status running, inside its
 * dates) and the rider is in its audience (everyone, a picked rider, a member of its group now). The oldest such
 * promotion takes him (the same order as a quote); with max riders full he waits on ITS waiting list and does not try
 * the next one (contract fixture onePerRider handover_full_waits_there). A promotion whose rides he has all used is
 * skipped. A rider no other promotion wants is simply free.
 * Owner decision 2026-12-11: a rider who has used ALL his rides of a promotion is done with it: his slot is freed at the
 * paid end that uses the last ride (freeIfRidesUsed, from countHold) and in the sweep, and he hands over the same way. He is never in two: the move goes through the same slot (slots.ts takeSlot).
 * Each freed slot is looked at once (handed_at), at most `limit` a call: an admin's End does the first batch in its own
 * transaction, the 5-minute job (jobs/housekeeping.ts sweep_promotions) does end dates and the rest of a big promotion.
 * Riders who look themselves (a quote, the Home tab) are moved at that look anyway (enrol.ts).
 */
export async function handOver(ex: Executor, now: Date, limit = 500, onlyPromotionId: string | null = null, groupsIn?: GroupMembership, onlyRiderId: string | null = null): Promise<number> {
  const freed = await sql<{ slot_id: string; country: string; rider_id: string | null }>`
    SELECT slot_id, country, rider_id FROM promotion_rider_slots
    WHERE released_at IS NOT NULL AND handed_at IS NULL AND (${onlyPromotionId}::text IS NULL OR promotion_id = ${onlyPromotionId})
      AND (${onlyRiderId}::text IS NULL OR rider_id = ${onlyRiderId})
    ORDER BY released_at, slot_id LIMIT ${limit} FOR UPDATE SKIP LOCKED`.execute(ex);
  if (freed.rows.length === 0) return 0;
  const groups = groupsIn ?? sqlGroups(ex);
  const running = new Map<string, PromotionRow[]>();
  let moved = 0;
  for (const slot of freed.rows) {
    if (slot.rider_id !== null) {
      if (!running.has(slot.country)) {
        const rows = await sql<PromotionRow>`
          SELECT * FROM promotions WHERE country = ${slot.country} AND status = 'running' AND starts_at <= ${now} AND ${now} < ends_at
          ORDER BY created_at, promotion_id`.execute(ex);
        running.set(slot.country, rows.rows);
      }
      for (const p of running.get(slot.country)!) {
        // Done there already (all his rides used): not a place for him.
        if (await ridesUsedUp(ex, p, slot.rider_id)) continue;
        // ensureEnrolment checks the audience, takes the slot (never two) and enrols. "waiting" (max riders full) settles
        // him on that promotion's waiting list: he does NOT try the next one.
        const state = await ensureEnrolment(ex, groups, p, slot.rider_id, now);
        if (state === "enrolled") moved += 1;
        if (state === "enrolled" || state === "waiting") break;
      }
    }
    await sql`UPDATE promotion_rider_slots SET handed_at = ${now} WHERE slot_id = ${slot.slot_id}`.execute(ex);
  }
  return moved;
}

/**
 * The paid end that uses the rider's LAST ride of the promotion (countHold), and the sweep: his slot there is freed at
 * once and he hands over to the oldest running promotion whose audience has him. True when the slot was freed.
 */
export async function freeIfRidesUsed(ex: Executor, promotionId: string, riderId: string, now: Date, groups?: GroupMembership): Promise<boolean> {
  const p = await promotionById(ex, promotionId);
  if (p === null || !(await ridesUsedUp(ex, p, riderId))) return false;
  const r = await sql`
    UPDATE promotion_rider_slots SET released_at = ${now}
    WHERE promotion_id = ${promotionId} AND rider_id = ${riderId} AND released_at IS NULL`.execute(ex);
  if (Number(r.numAffectedRows ?? 0n) === 0) return false;
  await handOver(ex, now, 10, promotionId, groups, riderId);
  return true;
}

/** Sweep safety net: open slots whose rider has used all the rides of that promotion are freed and handed over. */
export async function freeUsedUpSlots(ex: Executor, now: Date, limit = 500): Promise<number> {
  const r = await sql<{ promotion_id: string; rider_id: string }>`
    SELECT s.promotion_id, s.rider_id FROM promotion_rider_slots s JOIN promotions p ON p.promotion_id = s.promotion_id
    WHERE s.released_at IS NULL AND s.rider_id IS NOT NULL AND p.status IN ('running', 'paused')
      AND (SELECT count(*) FROM promotion_holds h WHERE h.source_id = s.promotion_id AND h.rider_id = s.rider_id AND h.state = 'counted') >= p.rides_per_rider
    ORDER BY s.taken_at, s.slot_id LIMIT ${limit}`.execute(ex);
  let freed = 0;
  for (const row of r.rows) if (await freeIfRidesUsed(ex, row.promotion_id, row.rider_id, now)) freed += 1;
  return freed;
}
