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

/**
 * Owner 2026-12-29 ("we need to fix that"; contract.json#driverBankDetails.approvedBank.stripeZone): in a zone whose
 * drivers give their bank on Stripe's form a bank cannot be typed, so the bank Stripe confirmed counts there: the one
 * who is paid has an active Connect account (payouts enabled). Only the card job asks this, and it pays only in such
 * zones (cardJobPaysPayoutSql); a payment by hand keeps bankStopSql. A bank typed before (a zone that typed, or an admin
 * seed) keeps its own review: while it is not approved the card job waits, as before.
 */
// The one paid is worked out once (payeeOfPayoutSql is a costly subquery); the cheap Stripe check comes first.
export const cardBankStopSql = (payoutId: RawBuilder<unknown>) =>
  sql<boolean>`(SELECT NOT (EXISTS (SELECT 1 FROM driver_payout_accounts sa WHERE sa.driver_id = cb.payee AND sa.status = 'active')
    AND NOT EXISTS (SELECT 1 FROM driver_bank_details sb WHERE sb.driver_id = cb.payee)) AND NOT ${bankIsApprovedSql(sql.ref("cb.payee"))}
    FROM (SELECT ${payeeOfPayoutSql(payoutId)} AS payee OFFSET 0) cb)`;

export async function isBankStopped(ex: Executor, payoutId: string): Promise<boolean> {
  return (await sql<{ stop: boolean }>`SELECT ${bankStopSql(sql`${payoutId}`)} AS stop`.execute(ex)).rows[0]!.stop;
}
/** Is this driver's own bank approved (no payout day is promised before)? */
export async function isBankApproved(ex: Executor, driverId: string): Promise<boolean> {
  return (await sql<{ ok: boolean }>`SELECT ${bankIsApprovedSql(sql`${driverId}`)} AS ok`.execute(ex)).rows[0]!.ok;
}
