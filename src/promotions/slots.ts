import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import { promoId } from "./audit.js";

/**
 * v0.18.213 draft (contract.json#promotions.onePerRider; owner HARD rule 2026-12-11): a rider can NEVER be in two
 * promotions at the same time. One open slot per rider and country (promotion_rider_slots, unique index
 * promotion_rider_slots_one_open): the database itself refuses a second one, whatever the code above it does.
 * A rider takes the slot when enrolled in a promotion and keeps it until that promotion ENDS (also while it is paused,
 * started for a later date, or his rides are used: he is still "in" it); then the slot is closed, never deleted.
 */

type Holder = { promotion_id: string; country: string };

/**
 * Takes the rider's place in this promotion. True: it is his (now or already); false: another promotion holds him.
 * STRICT (owner 2026-12-11, second answer): a rider joins a new promotion only after his current one has ENDED. No
 * enrolment ahead, also not in a promotion whose dates come after the current one's: while the current one is running,
 * paused or started for a later date, its slot stays open and every other promotion is refused.
 * The unique index refuses a second open slot in every case, also for two requests at the same instant.
 */
export async function takeSlot(ex: Executor, p: Holder, riderId: string, at: Date): Promise<boolean> {
  // A slot left open by a promotion that has ended (belt and braces: End and the sweep close them) is closed first.
  await sql`
    UPDATE promotion_rider_slots s SET released_at = ${at}
    FROM promotions o
    WHERE s.country = ${p.country} AND s.rider_id = ${riderId} AND s.released_at IS NULL AND o.promotion_id = s.promotion_id
      AND o.promotion_id <> ${p.promotion_id} AND o.status = 'ended'`.execute(ex);
  await sql`
    INSERT INTO promotion_rider_slots (slot_id, country, rider_id, promotion_id, taken_at)
    VALUES (${promoId("psl")}, ${p.country}, ${riderId}, ${p.promotion_id}, ${at})
    ON CONFLICT (country, rider_id) WHERE released_at IS NULL DO NOTHING`.execute(ex);
  const held = await sql<{ promotion_id: string }>`
    SELECT promotion_id FROM promotion_rider_slots WHERE country = ${p.country} AND rider_id = ${riderId} AND released_at IS NULL`.execute(ex);
  return held.rows[0]?.promotion_id === p.promotion_id;
}

/** The promotion ended: its riders are free for another one. */
export async function releaseSlots(ex: Executor, promotionId: string, at: Date): Promise<void> {
  await sql`UPDATE promotion_rider_slots SET released_at = ${at} WHERE promotion_id = ${promotionId} AND released_at IS NULL`.execute(ex);
}

/** Account erase: the rider's slots are closed and lose the rider id. */
export async function eraseSlots(ex: Executor, riderId: string, at: Date): Promise<number> {
  const r = await sql`UPDATE promotion_rider_slots SET released_at = coalesce(released_at, ${at}), rider_id = NULL WHERE rider_id = ${riderId}`.execute(ex);
  return Number(r.numAffectedRows ?? 0n);
}
