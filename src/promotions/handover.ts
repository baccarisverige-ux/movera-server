import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import { ensureEnrolment } from "./enrol.js";
import { sqlGroups } from "./groupsAdapter.js";
import type { GroupMembership } from "./ports.js";
import type { PromotionRow } from "./store.js";

/**
 * v0.18.213 draft (contract.json#promotions.onePerRider.handover; owner 2026-12-11, final form): when a promotion ENDS,
 * each rider it held moves AUTOMATICALLY to another promotion, if that one is running then (status running, inside its
 * dates) and the rider is in its audience (everyone, a picked rider, a member of its group now). The oldest such
 * promotion takes him (the same order as a quote); with max riders full he waits there like anyone else. A rider no
 * other promotion wants is simply free. He is never in two: the move goes through the same slot (slots.ts takeSlot).
 * Each freed slot is looked at once (handed_at), at most `limit` a call: an admin's End does the first batch in its own
 * transaction, the 5-minute job (jobs/housekeeping.ts sweep_promotions) does end dates and the rest of a big promotion.
 * Riders who look themselves (a quote, the Home tab) are moved at that look anyway (enrol.ts).
 */
export async function handOver(ex: Executor, now: Date, limit = 500, onlyPromotionId: string | null = null, groupsIn?: GroupMembership): Promise<number> {
  const freed = await sql<{ slot_id: string; country: string; rider_id: string | null }>`
    SELECT slot_id, country, rider_id FROM promotion_rider_slots
    WHERE released_at IS NOT NULL AND handed_at IS NULL AND (${onlyPromotionId}::text IS NULL OR promotion_id = ${onlyPromotionId})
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
        // ensureEnrolment checks the audience, takes the slot (never two) and enrols; "waiting" also settles him there.
        const state = await ensureEnrolment(ex, groups, p, slot.rider_id, now);
        if (state === "enrolled") {
          moved += 1;
          break;
        }
      }
    }
    await sql`UPDATE promotion_rider_slots SET handed_at = ${now} WHERE slot_id = ${slot.slot_id}`.execute(ex);
  }
  return moved;
}
