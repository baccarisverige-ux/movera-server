import { sql } from "kysely";
import type { Db, Executor, Trx } from "../db/db.js";
import { withinCommission, type AppliedDiscount } from "./engine.js";
import { sharedIdentity, type SharedReason } from "./fraud.js";
import { lockedAmount } from "./lock.js";
import { discountFareLine, type DiscountFareLine } from "./ports.js";
import { promoId } from "./audit.js";
import { freeIfRidesUsed } from "./handover.js";

/**
 * v0.18.213 draft (contract.json#promotions.counting; P8, Fable fix 5): a discount is HELD at booking, checked at board
 * (fraud; hook point: src/trips/ride/steps.ts driverStep "board", before fixMoveraCredit, Lane B wires it), re-priced on a
 * route change, COUNTED at the paid end and RELEASED on cancel or when the quote / booking is abandoned. The budget counts
 * what was really paid; a promotion pauses itself when paid + held reaches its budget (and runs again when a release
 * frees room). Every change of paid / held happens under a row lock on the promotion row, in the caller's transaction,
 * so two parallel bookings can never both take the last budget nor a rider's last ride.
 * The driver ledger is Lane B's: the discount fare line goes in the trip's fare_lines, Lane B credits the driver.
 */

type Locked = { status: string; paused_reason: string | null; budget_minor: string; paid_minor: string; held_minor: string; rides_per_rider: number };

async function lockPromotion(trx: Trx, id: string): Promise<Locked | null> {
  const r = await sql<Locked>`SELECT status, paused_reason, budget_minor, paid_minor, held_minor, rides_per_rider FROM promotions WHERE promotion_id = ${id} FOR UPDATE`.execute(trx);
  return r.rows[0] ?? null;
}

/** paid + held after a change; pauses (reason budget) when the budget is reached, runs again when it is not. */
async function moveMoney(trx: Trx, id: string, deltaHeld: number, deltaPaid: number, now: Date): Promise<void> {
  const after = sql`paid_minor + ${deltaPaid} + held_minor + ${deltaHeld}`;
  await sql`
    UPDATE promotions SET held_minor = held_minor + ${deltaHeld}, paid_minor = paid_minor + ${deltaPaid}, updated_at = ${now},
      status = CASE
        WHEN status = 'running' AND ${after} >= budget_minor THEN 'paused'
        WHEN status = 'paused' AND paused_reason = 'budget' AND ${after} < budget_minor THEN 'running'
        ELSE status END,
      paused_reason = CASE
        WHEN status = 'running' AND ${after} >= budget_minor THEN 'budget'
        WHEN status = 'paused' AND paused_reason = 'budget' AND ${after} < budget_minor THEN NULL
        ELSE paused_reason END
    WHERE promotion_id = ${id}`.execute(trx);
}

type Refusal = "not_running" | "budget" | "rides_used";
/** Why this discount cannot be held (the one rule of placeHold and discountStillThere), or null. */
async function holdRefusal(ex: Executor, p: Locked | null, applied: AppliedDiscount, riderId: string): Promise<Refusal | null> {
  if (p === null || p.status !== "running") return p?.paused_reason === "budget" ? "budget" : "not_running";
  if (Number(p.paid_minor) + Number(p.held_minor) + applied.amountMinor > Number(p.budget_minor)) return "budget";
  const taken = await sql<{ n: string }>`
    SELECT count(*) AS n FROM promotion_holds WHERE source_id = ${applied.id} AND rider_id = ${riderId} AND state IN ('held', 'counted')`.execute(ex);
  return Number(taken.rows[0]!.n) >= p.rides_per_rider ? "rides_used" : null;
}

/** Read only, no lock: could the quote's discount be held now? Asked before a card hold is placed for the lower price. */
export async function discountStillThere(ex: Executor, applied: AppliedDiscount, riderId: string): Promise<boolean> {
  if (applied.source !== "promotion") return false;
  const p = (await sql<Locked>`SELECT status, paused_reason, budget_minor, paid_minor, held_minor, rides_per_rider FROM promotions WHERE promotion_id = ${applied.id}`.execute(ex)).rows[0] ?? null;
  return (await holdRefusal(ex, p, applied, riderId)) === null;
}

export type HoldResult = { ok: true; holdId: string } | { ok: false; reason: Refusal };

/**
 * At booking: hold the quote's discount (its % + cap + amount are the price lock). `expiresAt`: the quote's expiry; a
 * hold whose booking never became a trip is released after it (sweepHolds).
 */
export async function placeHold(
  trx: Trx,
  input: { applied: AppliedDiscount; riderId: string; quoteId: string; tripId: string | null; currency: string; expiresAt: Date; now: Date },
): Promise<HoldResult> {
  const { applied } = input;
  if (applied.source !== "promotion") return { ok: false, reason: "not_running" };
  const p = await lockPromotion(trx, applied.id);
  const refused = await holdRefusal(trx, p, applied, input.riderId);
  if (refused !== null) return { ok: false, reason: refused };
  const holdId = promoId("phd");
  await sql`
    INSERT INTO promotion_holds (hold_id, source_type, source_id, rider_id, quote_id, trip_id, currency, percent_off, cap_minor, amount_minor, expires_at, created_at)
    VALUES (${holdId}, 'promotion', ${applied.id}, ${input.riderId}, ${input.quoteId}, ${input.tripId}, ${input.currency}, ${applied.percentOff},
      ${applied.capMinor}, ${applied.amountMinor}, ${input.expiresAt}, ${input.now})`.execute(trx);
  await moveMoney(trx, applied.id, applied.amountMinor, 0, input.now);
  return { ok: true, holdId };
}

/** The booking became a trip: the hold follows the trip from now on (no expiry while the trip is open). */
export async function attachTrip(trx: Trx, quoteId: string, tripId: string): Promise<void> {
  await sql`UPDATE promotion_holds SET trip_id = ${tripId} WHERE quote_id = ${quoteId} AND state = 'held'`.execute(trx);
}

type HoldRow = { hold_id: string; source_id: string; rider_id: string | null; currency: string; percent_off: number; cap_minor: string; amount_minor: string; state: string };

async function lockHold(trx: Trx, where: { tripId?: string; quoteId?: string }): Promise<HoldRow | null> {
  const r = where.tripId !== undefined
    ? await sql<HoldRow>`SELECT * FROM promotion_holds WHERE trip_id = ${where.tripId} FOR UPDATE`.execute(trx)
    : await sql<HoldRow>`SELECT * FROM promotion_holds WHERE quote_id = ${where.quoteId ?? ""} FOR UPDATE`.execute(trx);
  return r.rows[0] ?? null;
}

/** Cancel (or a refused ride): the held amount goes back to the budget and the ride back to the rider. */
export async function releaseHold(trx: Trx, where: { tripId?: string; quoteId?: string }, reason: string, now: Date): Promise<boolean> {
  const hold = await lockHold(trx, where);
  if (hold === null || hold.state !== "held") return false;
  await lockPromotion(trx, hold.source_id);
  await sql`UPDATE promotion_holds SET state = 'released', release_reason = ${reason}, settled_at = ${now} WHERE hold_id = ${hold.hold_id}`.execute(trx);
  await moveMoney(trx, hold.source_id, -Number(hold.amount_minor), 0, now);
  return true;
}

/**
 * A booked ride moved to a new time gives its discount back (its budget and its ride) before the discount of the new time's
 * price is held. The old row stays, released and without the ride: a ride has one hold row (promotion_holds.trip_id).
 */
export async function giveBackForNewTime(trx: Trx, tripId: string, now: Date): Promise<void> {
  if (await releaseHold(trx, { tripId }, "rescheduled", now)) await sql`UPDATE promotion_holds SET trip_id = NULL WHERE trip_id = ${tripId} AND state = 'released'`.execute(trx);
}

/**
 * At board (the driver is known; before Lane B fixes the Movera credit): refuse the discount when rider and driver share
 * a phone, an account or a device. Refused = released; b2 then drops the discount line before fixMoveraCredit, so the
 * rider pays the full fare and nothing is credited.
 */
export async function checkAtBoard(trx: Trx, input: { tripId: string; driverId: string; now: Date }): Promise<{ ok: true } | { ok: false; refused: SharedReason }> {
  const hold = await lockHold(trx, { tripId: input.tripId });
  if (hold === null || hold.state !== "held" || hold.rider_id === null) return { ok: true };
  const shared = await sharedIdentity(trx, hold.rider_id, input.driverId);
  if (shared === null) return { ok: true };
  await releaseHold(trx, { tripId: input.tripId }, shared, input.now);
  return { ok: false, refused: shared };
}

type Reprice = { newBaseMinor: number; mayRise: boolean; commissionMinor?: number | null };
/** The ONE rule of a new ride part before boarding, for the price of a route change (repricedMinor) and for the change (repriceHold). */
function reapplied(hold: HoldRow, p: Pick<Locked, "budget_minor" | "paid_minor" | "held_minor"> | null, input: Reprice): number {
  const old = Number(hold.amount_minor);
  const room = !input.mayRise ? old : Math.max(old, p === null ? 0 : Number(p.budget_minor) - Number(p.paid_minor) - Number(p.held_minor) + old);
  // Owner rule 2026-12-11: never more than Movera's commission on the ride as it is now.
  return withinCommission(Math.max(0, Math.min(room, lockedAmount({ percentOff: hold.percent_off, capMinor: Number(hold.cap_minor), amountMinor: old }, input.newBaseMinor))), input.commissionMinor);
}

/** Read only, no lock: what repriceHold would hold now. Null without an open hold. */
export async function repricedMinor(ex: Executor, tripId: string, input: Reprice): Promise<number | null> {
  const hold = (await sql<HoldRow>`SELECT * FROM promotion_holds WHERE trip_id = ${tripId} AND state = 'held'`.execute(ex)).rows[0];
  if (!hold) return null;
  const p = (await sql<Locked>`SELECT status, paused_reason, budget_minor, paid_minor, held_minor, rides_per_rider FROM promotions WHERE promotion_id = ${hold.source_id}`.execute(ex)).rows[0] ?? null;
  return reapplied(hold, p, input);
}

/**
 * Route change on the way (P9): a new fare version re-applies the SAME % and cap (locked at booking) to the new ride part.
 * Called at the re-price, beside Lane B's rewrite of trips.movera_credit_minor (contract.json#moveraCredit.fixedAtStart),
 * never at completion. The budget limits only a RISE: what is held for a ride is never cut because the budget was lowered or used (priceLock).
 * `mayRise` false (R9: only waiting, a raise or a fee moved, or nothing did): never above what is held.
 * Returns the new discount fare line (null: no open hold).
 */
export async function repriceHold(trx: Trx, input: Reprice & { tripId: string; now: Date }): Promise<DiscountFareLine | null> {
  const hold = await lockHold(trx, { tripId: input.tripId });
  if (hold === null || hold.state !== "held") return null;
  const p = await lockPromotion(trx, hold.source_id);
  const old = Number(hold.amount_minor);
  const amountMinor = reapplied(hold, p, input);
  await sql`UPDATE promotion_holds SET amount_minor = ${amountMinor} WHERE hold_id = ${hold.hold_id}`.execute(trx);
  await moveMoney(trx, hold.source_id, amountMinor - old, 0, input.now);
  return discountFareLine(amountMinor, hold.currency, { type: "promotion", id: hold.source_id });
}

/**
 * K's order (REPORT-K 1e209651, choice A; rule: a rider never pays more than the price she confirmed): a route change that
 * waits for the driver's yes holds its RISE in the budget at her confirm, so the yes finds it there (repriceHold keeps
 * what is held) and asks the budget nothing again. False when the budget has no room left for it (under the promotion's
 * row lock, so two riders can never both take the last room): she is asked to take a new price.
 */
export async function holdRise(trx: Trx, input: { tripId: string; toMinor: number; now: Date }): Promise<boolean> {
  const hold = await lockHold(trx, { tripId: input.tripId });
  if (hold === null || hold.state !== "held") return true;
  const rise = input.toMinor - Number(hold.amount_minor);
  if (rise <= 0) return true;
  const p = await lockPromotion(trx, hold.source_id);
  if (p === null || Number(p.budget_minor) - Number(p.paid_minor) - Number(p.held_minor) < rise) return false;
  await sql`UPDATE promotion_holds SET amount_minor = ${input.toMinor} WHERE hold_id = ${hold.hold_id}`.execute(trx);
  await moveMoney(trx, hold.source_id, rise, 0, input.now);
  return true;
}

/**
 * The change that held a rise was not made (the driver said no, she withdrew it, it ran out, the ride changed driver):
 * the hold goes back to the discount the ride shows now (`toMinor`), and the rise to the budget. Never raises a hold.
 */
export async function releaseRise(trx: Trx, input: { tripId: string; toMinor: number; now: Date }): Promise<void> {
  const hold = await lockHold(trx, { tripId: input.tripId });
  if (hold === null || hold.state !== "held") return;
  const back = Number(hold.amount_minor) - Math.max(0, input.toMinor);
  if (back <= 0) return;
  await lockPromotion(trx, hold.source_id);
  await sql`UPDATE promotion_holds SET amount_minor = amount_minor - ${back} WHERE hold_id = ${hold.hold_id}`.execute(trx);
  await moveMoney(trx, hold.source_id, -back, 0, input.now);
}

/** The rule locked at booking (% and cap) and what is held for a ride whose discount is still open, or null. */
export async function openHoldOf(ex: Executor, tripId: string): Promise<{ sourceId: string; currency: string; percentOff: number; capMinor: number; heldMinor: number } | null> {
  const h = (await sql<HoldRow>`SELECT * FROM promotion_holds WHERE trip_id = ${tripId} AND state = 'held'`.execute(ex)).rows[0];
  return h ? { sourceId: h.source_id, currency: h.currency, percentOff: h.percent_off, capMinor: Number(h.cap_minor), heldMinor: Number(h.amount_minor) } : null;
}

/**
 * At the paid end, inside the completing transaction: count what Lane B really credited (creditTrip: the board value
 * trips.movera_credit_minor, capped to fare - wallet), never more than the hold. `creditedMinor` null = the hold as is.
 * Returns the final discount fare line (the receipt shows it).
 */
export async function countHold(trx: Trx, input: { tripId: string; creditedMinor: number | null; now: Date }): Promise<DiscountFareLine | null> {
  const hold = await lockHold(trx, { tripId: input.tripId });
  if (hold === null || hold.state !== "held") return null;
  await lockPromotion(trx, hold.source_id);
  const held = Number(hold.amount_minor);
  const amountMinor = Math.max(0, Math.min(held, input.creditedMinor ?? held));
  await sql`UPDATE promotion_holds SET state = 'counted', amount_minor = ${amountMinor}, settled_at = ${input.now} WHERE hold_id = ${hold.hold_id}`.execute(trx);
  await moveMoney(trx, hold.source_id, -held, amountMinor, input.now);
  // Owner decision 2026-12-11: the paid end that uses his LAST ride frees his slot and hands him over at that moment.
  if (hold.rider_id !== null) await freeIfRidesUsed(trx, hold.source_id, hold.rider_id, input.now);
  return discountFareLine(amountMinor, hold.currency, { type: "promotion", id: hold.source_id });
}

/** Holds of quotes / bookings that never became a trip, past their expiry, are released (beside sweepQuotes, b2). */
export async function sweepHolds(db: Db, now: Date): Promise<number> {
  const due = await sql<{ quote_id: string }>`SELECT quote_id FROM promotion_holds WHERE state = 'held' AND trip_id IS NULL AND expires_at < ${now}`.execute(db);
  let released = 0;
  for (const { quote_id } of due.rows) {
    if (await db.transaction().execute((trx) => releaseHold(trx, { quoteId: quote_id }, "expired", now))) released += 1;
  }
  return released;
}
