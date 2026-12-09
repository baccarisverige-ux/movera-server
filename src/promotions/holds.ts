import { sql } from "kysely";
import type { Db, Trx } from "../db/db.js";
import type { AppliedDiscount } from "./engine.js";
import { sharedIdentity, type SharedReason } from "./fraud.js";
import { lockedAmount } from "./lock.js";
import type { DiscountFareLine, DriverCredit } from "./ports.js";
import { promoId } from "./audit.js";

/**
 * v0.18.213 draft (contract.json#promotions.counting; P8, Fable fix 5): a discount is HELD at booking, COUNTED at
 * completion and RELEASED on cancel or when the quote / booking is abandoned. The budget counts what was really paid;
 * a source pauses itself when paid + held reaches its budget (and runs again when a release frees room). Every change
 * of paid / held happens under a row lock on the promotion or voucher row, in the caller's transaction, so two parallel
 * bookings can never both take the last budget, nor a rider's last ride, nor a voucher's last use.
 */

type Source = { table: "promotions" | "vouchers"; key: "promotion_id" | "voucher_id" };
const SOURCE: Record<"promotion" | "voucher", Source> = { promotion: { table: "promotions", key: "promotion_id" }, voucher: { table: "vouchers", key: "voucher_id" } };

type Locked = { status: string; paused_reason: string | null; budget_minor: string; paid_minor: string; held_minor: string; limit_per_rider: number; limit_total: number | null };

async function lockSource(trx: Trx, type: "promotion" | "voucher", id: string): Promise<Locked | null> {
  const r = type === "promotion"
    ? await sql<Locked>`SELECT status, paused_reason, budget_minor, paid_minor, held_minor, rides_per_rider AS limit_per_rider, NULL::int AS limit_total FROM promotions WHERE promotion_id = ${id} FOR UPDATE`.execute(trx)
    : await sql<Locked>`SELECT status, paused_reason, budget_minor, paid_minor, held_minor, max_uses_per_rider AS limit_per_rider, max_uses_total AS limit_total FROM vouchers WHERE voucher_id = ${id} FOR UPDATE`.execute(trx);
  return r.rows[0] ?? null;
}

/** paid + held after a change; pauses (reason budget) when the budget is reached, runs again when it is not. */
async function moveMoney(trx: Trx, type: "promotion" | "voucher", id: string, deltaHeld: number, deltaPaid: number, now: Date): Promise<void> {
  const s = SOURCE[type];
  await sql`
    UPDATE ${sql.table(s.table)} SET held_minor = held_minor + ${deltaHeld}, paid_minor = paid_minor + ${deltaPaid}, updated_at = ${now},
      status = CASE
        WHEN status = 'running' AND paid_minor + ${deltaPaid} + held_minor + ${deltaHeld} >= budget_minor THEN 'paused'
        WHEN status = 'paused' AND paused_reason = 'budget' AND paid_minor + ${deltaPaid} + held_minor + ${deltaHeld} < budget_minor THEN 'running'
        ELSE status END,
      paused_reason = CASE
        WHEN status = 'running' AND paid_minor + ${deltaPaid} + held_minor + ${deltaHeld} >= budget_minor THEN 'budget'
        WHEN status = 'paused' AND paused_reason = 'budget' AND paid_minor + ${deltaPaid} + held_minor + ${deltaHeld} < budget_minor THEN NULL
        ELSE paused_reason END
    WHERE ${sql.ref(s.key)} = ${id}`.execute(trx);
}

export type HoldResult = { ok: true; holdId: string } | { ok: false; reason: "not_running" | "budget" | "rides_used" | "uses_used" };

/**
 * At booking: hold the quote's discount (its % + cap + amount are the price lock). `expiresAt`: the quote's expiry; a
 * hold whose booking never became a trip is released after it (sweepHolds).
 */
export async function placeHold(
  trx: Trx,
  input: { applied: AppliedDiscount; riderId: string; quoteId: string; tripId: string | null; currency: string; expiresAt: Date; now: Date },
): Promise<HoldResult> {
  const { applied } = input;
  if (applied.source === "invite") return { ok: false, reason: "not_running" };
  const src = await lockSource(trx, applied.source, applied.id);
  if (src === null || src.status !== "running") return { ok: false, reason: src?.paused_reason === "budget" ? "budget" : "not_running" };
  if (Number(src.paid_minor) + Number(src.held_minor) + applied.amountMinor > Number(src.budget_minor)) return { ok: false, reason: "budget" };
  const taken = await sql<{ rider: string; total: string }>`
    SELECT count(*) FILTER (WHERE rider_id = ${input.riderId}) AS rider, count(*) AS total FROM promotion_holds
    WHERE source_type = ${applied.source} AND source_id = ${applied.id} AND state IN ('held', 'counted')`.execute(trx);
  if (Number(taken.rows[0]!.rider) >= src.limit_per_rider) return { ok: false, reason: applied.source === "voucher" ? "uses_used" : "rides_used" };
  if (src.limit_total !== null && Number(taken.rows[0]!.total) >= src.limit_total) return { ok: false, reason: "uses_used" };
  const holdId = promoId("phd");
  await sql`
    INSERT INTO promotion_holds (hold_id, source_type, source_id, rider_id, quote_id, trip_id, currency, percent_off, cap_minor, amount_minor, expires_at, created_at)
    VALUES (${holdId}, ${applied.source}, ${applied.id}, ${input.riderId}, ${input.quoteId}, ${input.tripId}, ${input.currency}, ${applied.percentOff},
      ${applied.capMinor}, ${applied.amountMinor}, ${input.expiresAt}, ${input.now})`.execute(trx);
  await moveMoney(trx, applied.source, applied.id, applied.amountMinor, 0, input.now);
  return { ok: true, holdId };
}

/** The booking became a trip: the hold follows the trip from now on (no expiry while the trip is open). */
export async function attachTrip(trx: Trx, quoteId: string, tripId: string): Promise<void> {
  await sql`UPDATE promotion_holds SET trip_id = ${tripId} WHERE quote_id = ${quoteId} AND state = 'held'`.execute(trx);
}

type HoldRow = { hold_id: string; source_type: "promotion" | "voucher"; source_id: string; rider_id: string | null; currency: string; percent_off: number; cap_minor: string; amount_minor: string; state: string };

async function lockHold(trx: Trx, where: { tripId?: string; quoteId?: string }): Promise<HoldRow | null> {
  const r = where.tripId !== undefined
    ? await sql<HoldRow>`SELECT * FROM promotion_holds WHERE trip_id = ${where.tripId} FOR UPDATE`.execute(trx)
    : await sql<HoldRow>`SELECT * FROM promotion_holds WHERE quote_id = ${where.quoteId ?? ""} FOR UPDATE`.execute(trx);
  return r.rows[0] ?? null;
}

/** Cancel (or a refused completion): the held amount goes back to the budget and the ride back to the rider. */
export async function releaseHold(trx: Trx, where: { tripId?: string; quoteId?: string }, reason: string, now: Date): Promise<boolean> {
  const hold = await lockHold(trx, where);
  if (hold === null || hold.state !== "held") return false;
  await lockSource(trx, hold.source_type, hold.source_id);
  await sql`UPDATE promotion_holds SET state = 'released', release_reason = ${reason}, settled_at = ${now} WHERE hold_id = ${hold.hold_id}`.execute(trx);
  await moveMoney(trx, hold.source_type, hold.source_id, -Number(hold.amount_minor), 0, now);
  return true;
}

export type CountResult = { line: DiscountFareLine | null; refused?: SharedReason };

/**
 * At completion, inside the completing transaction: count the held discount (the same % and cap again when the ride
 * part changed on the way: `changedBaseMinor`), credit it to the driver (DriverCredit, Lane B job 1) and return the
 * fare line. Refused (released, no discount) when rider and driver share a phone, an account or a device.
 */
export async function countHold(
  trx: Trx,
  credit: DriverCredit,
  input: { tripId: string; driverId: string; changedBaseMinor: number | null; now: Date },
): Promise<CountResult> {
  const hold = await lockHold(trx, { tripId: input.tripId });
  if (hold === null || hold.state !== "held") return { line: null };
  const shared = hold.rider_id === null ? null : await sharedIdentity(trx, hold.rider_id, input.driverId);
  if (shared !== null) {
    await releaseHold(trx, { tripId: input.tripId }, shared, input.now);
    return { line: null, refused: shared };
  }
  await lockSource(trx, hold.source_type, hold.source_id);
  const amountMinor = lockedAmount({ percentOff: hold.percent_off, capMinor: Number(hold.cap_minor), amountMinor: Number(hold.amount_minor) }, input.changedBaseMinor);
  await sql`UPDATE promotion_holds SET state = 'counted', amount_minor = ${amountMinor}, settled_at = ${input.now} WHERE hold_id = ${hold.hold_id}`.execute(trx);
  await moveMoney(trx, hold.source_type, hold.source_id, -Number(hold.amount_minor), amountMinor, input.now);
  if (amountMinor <= 0) return { line: null };
  const line: DiscountFareLine = { kind: "discount", paidBy: "movera", amountMinor, source: { type: hold.source_type, id: hold.source_id } };
  await credit.creditDriver({ tripId: input.tripId, driverId: input.driverId, currency: hold.currency, line });
  return { line };
}

/** Holds of quotes / bookings that never became a trip, past their expiry, are released (beside sweepQuotes, b2). */
export async function sweepHolds(db: Db, now: Date): Promise<number> {
  const due = await sql<{ quote_id: string }>`SELECT quote_id FROM promotion_holds WHERE state = 'held' AND trip_id IS NULL AND expires_at < ${now}`.execute(db);
  let released = 0;
  for (const { quote_id } of due.rows) {
    const done = await db.transaction().execute((trx) => releaseHold(trx, { quoteId: quote_id }, "expired", now));
    if (done) released += 1;
  }
  return released;
}
