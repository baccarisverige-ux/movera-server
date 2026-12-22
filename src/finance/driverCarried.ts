import { sql } from "kysely";
import type { Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { paidByRider } from "../payments/cardPays.js";
import { debtOf } from "../rules/commission.js";
import { debtPaidEnd, driverTotalOf } from "../trips/projection.js";

/**
 * v0.18.242 (contract.json#finish.refund.driverShare, Fable 1 2026-12-22): the ONE rule for money that goes back to the rider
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
 * What to take now, with every refund row and lost dispute of the ride already written (this one too). The caller writes it
 * as ONE adjustment. Movera's credit entry always stays (Fable 1, 2026-12-22): then the payout, his number on the ride, the
 * ride list, GET /driver/earnings and the yearly report agree. A reversal written by an older server counts as taken.
 * `trip` = the locked row.
 */
export async function driverCarriedShare(trx: Trx, trip: TripRow): Promise<number> {
  if (!trip.driver_id) return 0;
  const sums = await sql<{ refunds: string; disputes: string; clawed: string; kept: string; reversed: string }>`
    SELECT (SELECT coalesce(sum(amount_minor), 0) FROM refunds WHERE trip_id = ${trip.trip_id} AND from_driver AND status = 'done') AS refunds,
           (SELECT coalesce(sum(amount_minor), 0) FROM card_disputes WHERE trip_id = ${trip.trip_id} AND status = 'lost') AS disputes,
           (SELECT coalesce(sum(clawed_back_minor), 0) FROM card_disputes WHERE trip_id = ${trip.trip_id}) AS clawed,
           (SELECT coalesce(sum(held_kept_minor), 0) FROM card_dispute_adjustments WHERE trip_id = ${trip.trip_id}) AS kept,
           (SELECT coalesce(-sum(amount_minor), 0) FROM earnings_entries WHERE trip_id = ${trip.trip_id} AND kind = 'movera_credit' AND amount_minor < 0) AS reversed`.execute(trx);
  const n = Object.fromEntries(Object.entries(sums.rows[0]!).map(([k, v]) => [k, Number(v)])) as Record<keyof (typeof sums.rows)[number], number>;
  const paid = Math.max(0, paidByRider(trip) - (debtPaidEnd(trip) ? debtOf(trip.fare_lines) : 0));
  const before = Number(trip.driver_refund_taken_minor ?? 0) + n.clawed + n.reversed;
  const stillHas = Math.max(0, driverTotalOf(trip) - n.kept - n.reversed);
  return Math.max(0, Math.min(stillHas, carriedTarget(Number(trip.driver_earnings_minor ?? 0), n.refunds + n.disputes, paid) - before));
}
