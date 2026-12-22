import { sql } from "kysely";
import type { Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { paidByRider } from "../payments/cardPays.js";
import { debtOf } from "../rules/commission.js";
import { debtPaidEnd, driverTotalOf } from "../trips/projection.js";

/**
 * v0.18.242 (contract.json#moveraCredit.reversal, Fable 1 2026-12-22): the ONE rule for money that goes back to the rider
 * and that the driver carries: a refund "taken from the driver" and a lost card dispute. He loses his share of the ride x
 * that money / what the rider paid for the ride (price less Movera's discount, less an old fee collected with it; the
 * wallet part counts as paid). It is counted over all such refunds and disputes of the ride together and rounded once, so
 * parts never add up to more or less than the whole. Never more than he still has on the trip; tip, pickup pay and bonus
 * are never part of it. Money that Movera carries takes nothing from him and never comes here.
 */
export function carriedTarget(shareMinor: number, carriedMinor: number, paidMinor: number): number {
  if (shareMinor <= 0 || paidMinor <= 0 || carriedMinor <= 0) return 0;
  const [s, p, c] = [BigInt(shareMinor), BigInt(paidMinor), BigInt(Math.min(carriedMinor, paidMinor))];
  return Number((2n * s * c + p) / (2n * p));
}

/**
 * What to take now, with every refund row and lost dispute of the ride already written (this one too).
 * `credit` = the part of `take` that is Movera's credit going back (pay in the car, once the driver has carried the whole
 * ride): the caller writes it as the reversal entry and the rest as an adjustment. `trip` = the locked row.
 */
export async function driverCarriedShare(trx: Trx, trip: TripRow): Promise<{ take: number; credit: number }> {
  if (!trip.driver_id) return { take: 0, credit: 0 };
  const sums = await sql<{ refunds: string; disputes: string; clawed: string; kept: string; credit: string; reversed: string; reversed_in_refunds: string }>`
    SELECT (SELECT coalesce(sum(amount_minor), 0) FROM refunds WHERE trip_id = ${trip.trip_id} AND from_driver AND status = 'done') AS refunds,
           (SELECT coalesce(sum(amount_minor), 0) FROM card_disputes WHERE trip_id = ${trip.trip_id} AND status = 'lost') AS disputes,
           (SELECT coalesce(sum(clawed_back_minor), 0) FROM card_disputes WHERE trip_id = ${trip.trip_id}) AS clawed,
           (SELECT coalesce(sum(held_kept_minor), 0) FROM card_dispute_adjustments WHERE trip_id = ${trip.trip_id}) AS kept,
           (SELECT coalesce(sum(amount_minor), 0) FROM earnings_entries WHERE trip_id = ${trip.trip_id} AND kind = 'movera_credit' AND amount_minor > 0) AS credit,
           (SELECT coalesce(-sum(amount_minor), 0) FROM earnings_entries WHERE trip_id = ${trip.trip_id} AND kind = 'movera_credit' AND amount_minor < 0) AS reversed,
           (SELECT coalesce(sum(r.driver_share_minor + coalesce(e.amount_minor, 0)), 0) FROM refunds r LEFT JOIN earnings_entries e ON e.entry_id = r.driver_entry_id WHERE r.trip_id = ${trip.trip_id}) AS reversed_in_refunds`.execute(trx);
  const n = Object.fromEntries(Object.entries(sums.rows[0]!).map(([k, v]) => [k, Number(v)])) as Record<keyof (typeof sums.rows)[number], number>;
  const paid = Math.max(0, paidByRider(trip) - (debtPaidEnd(trip) ? debtOf(trip.fare_lines) : 0));
  const carried = Math.min(paid, n.refunds + n.disputes);
  // A reversal written under this rule is already inside the refund's own share; one from before it is added.
  const before = Number(trip.driver_refund_taken_minor ?? 0) + n.clawed + (n.reversed > 0 && n.reversed_in_refunds <= 0 ? n.reversed : 0);
  const stillHas = Math.max(0, driverTotalOf(trip) - n.kept);
  const take = Math.max(0, Math.min(stillHas, carriedTarget(Number(trip.driver_earnings_minor ?? 0), carried, paid) - before));
  const credit = trip.payment_method === "cash" && carried >= paid && n.credit > 0 && n.reversed === 0 && take >= n.credit ? n.credit : 0;
  return { take, credit };
}
