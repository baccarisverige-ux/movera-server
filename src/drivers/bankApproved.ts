import { sql, type RawBuilder } from "kysely";
import type { Executor } from "../db/db.js";

/**
 * Money leaves to a driver only while his bank is approved. Asked by "Mark as paid" (admin/payouts.ts) and, through
 * sendStopSql, by every transfer of the card job (payments/connect.ts). No bank has a review yet, so nobody's is approved.
 */
export const bankApprovedSql = (_driverId: RawBuilder<unknown>) => sql<boolean>`false`;

/** Which payouts need the approved bank of their driver: all of them, in every zone. The one line that says so. */
const bankNeededSql = (_payoutId: RawBuilder<unknown>) => sql<boolean>`true`;

/** SQL: the payout `payoutId` (a column reference) waits, because its driver's bank is needed and not approved. */
export const bankStopSql = (payoutId: RawBuilder<unknown>) =>
  sql<boolean>`(${bankNeededSql(payoutId)} AND NOT EXISTS (SELECT 1 FROM payouts ba WHERE ba.payout_id = ${payoutId} AND ${bankApprovedSql(sql`ba.driver_id`)}))`;

export async function isBankStopped(ex: Executor, payoutId: string): Promise<boolean> {
  return (await sql<{ stop: boolean }>`SELECT ${bankStopSql(sql`${payoutId}`)} AS stop`.execute(ex)).rows[0]!.stop;
}
