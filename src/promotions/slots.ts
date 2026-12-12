import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import { promoId } from "./audit.js";

/**
 * v0.18.213 draft (contract.json#promotions.onePerRider; owner HARD rule 2026-12-11, final form): a rider is NEVER in
 * two promotions at once. One open slot per rider and country (promotion_rider_slots, unique index
 * promotion_rider_slots_one_open): the database itself refuses a second one, whatever the code above it does.
 * - A promotion that includes riders another promotion holds may be saved and started: those riders stay on the first
 *   one only, and the new one does not apply to them while the first holds them (no slot, no enrolment, no discount).
 * - The slot is kept until the promotion ENDS (also while it is paused or started for a later date), or until the rider
 *   has used ALL his rides of it (owner decision 2026-12-11: counted at the paid end of his last ride); then it is
 *   closed, never deleted.
 * - THE HANDOVER: when the first promotion ends (its end date, or an admin's End), each of its riders moves by himself
 *   to another promotion that is running then, if he is in its audience (handover.ts): at once for an admin's End, within
 *   five minutes for an end date, and in any case at the rider's own next look.
 */

type Holder = { promotion_id: string; country: string };

/**
 * Takes the rider's place in this promotion. True: it is his (now or already); false: another promotion holds him.
 * A rider joins another promotion only after his current one has ENDED. No enrolment ahead, also not in a promotion
 * whose dates come after the current one's: while the current one is running, paused or started for a later date, its
 * slot stays open and no other promotion gets him.
 * The unique index refuses a second open slot in every case, also for two requests at the same instant.
 */
export async function takeSlot(ex: Executor, p: Holder, riderId: string, at: Date): Promise<boolean> {
  // A slot left open by a promotion that has ended, or whose rides he has all used (belt and braces: End, the paid end
  // of his last ride and the sweep close them), is closed first.
  await sql`
    UPDATE promotion_rider_slots s SET released_at = ${at}
    FROM promotions o
    WHERE s.country = ${p.country} AND s.rider_id = ${riderId} AND s.released_at IS NULL AND o.promotion_id = s.promotion_id
      AND o.promotion_id <> ${p.promotion_id}
      AND (o.status = 'ended' OR (SELECT count(*) FROM promotion_holds h WHERE h.source_id = o.promotion_id AND h.rider_id = s.rider_id AND h.state = 'counted') >= o.rides_per_rider)`.execute(ex);
  await sql`
    INSERT INTO promotion_rider_slots (slot_id, country, rider_id, promotion_id, taken_at)
    VALUES (${promoId("psl")}, ${p.country}, ${riderId}, ${p.promotion_id}, ${at})
    ON CONFLICT (country, rider_id) WHERE released_at IS NULL DO NOTHING`.execute(ex);
  const held = await sql<{ promotion_id: string }>`
    SELECT promotion_id FROM promotion_rider_slots WHERE country = ${p.country} AND rider_id = ${riderId} AND released_at IS NULL`.execute(ex);
  return held.rows[0]?.promotion_id === p.promotion_id;
}

/** The promotion ended: its riders are free for another one (the handover then looks at each of them once). */
export async function releaseSlots(ex: Executor, promotionId: string, at: Date): Promise<number> {
  const r = await sql`UPDATE promotion_rider_slots SET released_at = ${at} WHERE promotion_id = ${promotionId} AND released_at IS NULL`.execute(ex);
  return Number(r.numAffectedRows ?? 0n);
}

/** Account erase: the rider's slots are closed and lose the rider id. */
export async function eraseSlots(ex: Executor, riderId: string, at: Date): Promise<number> {
  const r = await sql`UPDATE promotion_rider_slots SET released_at = coalesce(released_at, ${at}), rider_id = NULL WHERE rider_id = ${riderId}`.execute(ex);
  return Number(r.numAffectedRows ?? 0n);
}
