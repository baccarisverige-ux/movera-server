import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import { promoId } from "./audit.js";

/**
 * v0.18.213 draft (contract.json#promotions.onePerRider; owner HARD rule 2026-12-11): a rider can NEVER be in two
 * promotions at the same time. One open slot per rider and country (promotion_rider_slots, unique index
 * promotion_rider_slots_one_open): the database itself refuses a second one, whatever the code above it does.
 * A rider takes the slot when enrolled in a promotion and keeps it until that promotion ends (also while it is paused
 * or his rides are used: he is still "in" it); then the slot is closed, never deleted.
 */

type Window = { promotion_id: string; country: string; starts_at: Date; ends_at: Date };

/**
 * Takes the rider's place in this promotion. True: he may be enrolled; false: another promotion holds him at the same
 * time. "At the same time" is about the promotions' dates: a rider may be enrolled now in a promotion that starts after
 * his current one has ended (a booked ride is judged at its pickup time), never in two whose dates overlap.
 * 1. Enrolled in another running or paused promotion of the country whose dates overlap this one's: refused.
 * 2. The open slot belongs to a promotion that is over before this one starts: that slot is closed and this one takes it.
 * 3. The open slot belongs to a promotion that starts after this one ends: he is enrolled here without a second slot.
 * The unique index refuses a second open slot in every case, also for two requests at the same instant.
 */
export async function takeSlot(ex: Executor, p: Window, riderId: string, at: Date): Promise<boolean> {
  const clash = await sql`
    SELECT 1 FROM promotion_enrolments e JOIN promotions o ON o.promotion_id = e.promotion_id
    WHERE e.rider_id = ${riderId} AND e.state = 'enrolled' AND o.promotion_id <> ${p.promotion_id} AND o.country = ${p.country}
      AND o.status IN ('running', 'paused') AND o.starts_at < ${p.ends_at} AND ${p.starts_at} < o.ends_at LIMIT 1`.execute(ex);
  if (clash.rows.length > 0) return false;
  await sql`
    UPDATE promotion_rider_slots s SET released_at = ${at}
    FROM promotions o
    WHERE s.country = ${p.country} AND s.rider_id = ${riderId} AND s.released_at IS NULL AND o.promotion_id = s.promotion_id
      AND o.promotion_id <> ${p.promotion_id} AND (o.ends_at <= ${p.starts_at} OR o.status = 'ended')`.execute(ex);
  await sql`
    INSERT INTO promotion_rider_slots (slot_id, country, rider_id, promotion_id, taken_at)
    VALUES (${promoId("psl")}, ${p.country}, ${riderId}, ${p.promotion_id}, ${at})
    ON CONFLICT (country, rider_id) WHERE released_at IS NULL DO NOTHING`.execute(ex);
  const held = await sql<{ promotion_id: string; starts_at: Date }>`
    SELECT s.promotion_id, o.starts_at FROM promotion_rider_slots s JOIN promotions o ON o.promotion_id = s.promotion_id
    WHERE s.country = ${p.country} AND s.rider_id = ${riderId} AND s.released_at IS NULL`.execute(ex);
  const holder = held.rows[0];
  if (holder === undefined) return false;
  return holder.promotion_id === p.promotion_id || holder.starts_at.getTime() >= p.ends_at.getTime();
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
