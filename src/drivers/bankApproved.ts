import { sql, type RawBuilder } from "kysely";
import type { Executor } from "../db/db.js";
import { payeeOfPayoutSql } from "../payments/companyStop.js";
import { bankIsApprovedSql } from "./bankReviewState.js";

/**
 * contract.json#driverBankDetails.approvedBank: money leaves only while the bank of the one who is PAID is approved (the
 * driver; for a company's payout its owner), in every zone. Asked by "Mark as paid" (admin/payouts.ts) and, through
 * sendStopSql, by every transfer of the card job (payments/connect.ts).
 */

/** SQL: the payout `payoutId` (a column reference) waits, because the bank of the one who is paid is not approved. */
export const bankStopSql = (payoutId: RawBuilder<unknown>) => sql<boolean>`(NOT ${bankIsApprovedSql(payeeOfPayoutSql(payoutId))})`;

export async function isBankStopped(ex: Executor, payoutId: string): Promise<boolean> {
  return (await sql<{ stop: boolean }>`SELECT ${bankStopSql(sql`${payoutId}`)} AS stop`.execute(ex)).rows[0]!.stop;
}
/** Is this driver's own bank approved (no payout day is promised before)? */
export async function isBankApproved(ex: Executor, driverId: string): Promise<boolean> {
  return (await sql<{ ok: boolean }>`SELECT ${bankIsApprovedSql(sql`${driverId}`)} AS ok`.execute(ex)).rows[0]!.ok;
}
