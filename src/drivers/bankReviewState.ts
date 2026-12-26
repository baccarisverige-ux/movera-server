import { sql, type ColumnType, type RawBuilder } from "kysely";
import type { Executor, Trx } from "../db/db.js";

/**
 * contract.json#driverBankDetails.review (v0.18.332): the one place that says how far a driver's bank is. Read from the typed
 * details, the newest statement file (a waiting renewal is newer than its document) and the decision on exactly these two.
 */
export const BANK_STATEMENT = "bank_statement";
export type BankState = "none" | "statement_missing" | "in_review" | "refused" | "approved";
export type StatementState = "none" | "in_review" | "clear" | "rejected" | "approved";
export type AdminBankReview = { state: BankState; statement: StatementState; last4?: string };

type At = ColumnType<Date, Date, Date>;
declare module "../db/schema.js" {
  interface Database {
    driver_bank_reviews: {
      review_id: ColumnType<string, never, never>;
      driver_id: string;
      bank_id: string;
      document_id: string;
      file_at: At;
      decision: "approved" | "rejected";
      note: string | null;
      decided_by: string;
      decided_at: At;
      ended_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
    };
  }
}

/**
 * SQL: one row for the driver `driverId` (a column reference): state, statement, last4 and waiting_since. A statement row
 * without a file is not sent. An approved document is a CLEAR statement, one stored as expired too (asRead); only a decision that still
 * counts, on this bank and this file, makes the bank approved or refused.
 */
export const bankFactsSql = (driverId: RawBuilder<unknown>) => sql`(
  SELECT g.state, g.last4,
         CASE WHEN g.file IS NULL THEN 'none' WHEN g.file = 'approved' AND g.state <> 'approved' THEN 'clear' ELSE g.file END AS statement,
         CASE WHEN g.state = 'in_review' THEN greatest(g.saved_at, g.file_at) END AS waiting_since
    FROM (SELECT f.*, CASE WHEN f.bank_id IS NULL THEN 'none' WHEN f.file IS NULL THEN 'statement_missing'
                           WHEN f.file = 'rejected' OR (f.file = 'approved' AND f.decision = 'rejected') THEN 'refused'
                           WHEN f.file = 'approved' AND f.decision = 'approved' THEN 'approved' ELSE 'in_review' END AS state
            FROM (SELECT b.bank_id, b.last4, b.saved_at, n.file_at, n.file,
                         (SELECT r.decision FROM driver_bank_reviews r WHERE r.driver_id = w.id AND r.ended_at IS NULL AND r.bank_id = b.bank_id AND r.document_id = n.document_id AND r.file_at = n.file_at) AS decision
                    FROM (SELECT ${driverId} AS id) w
                    LEFT JOIN driver_bank_details b ON b.driver_id = w.id
                    LEFT JOIN LATERAL (
                      SELECT s.document_id, coalesce(rn.uploaded_at, s.uploaded_at) AS file_at, coalesce(rn.status, CASE WHEN s.status = 'expired' THEN 'approved' ELSE s.status END) AS file
                        FROM documents s LEFT JOIN document_renewals rn ON rn.document_id = s.document_id
                       WHERE s.owner_kind = 'driver' AND s.owner_id = w.id AND s.type = ${sql.lit(BANK_STATEMENT)}
                         AND (rn.renewal_id IS NOT NULL OR (s.file_name IS NOT NULL AND s.uploaded_at IS NOT NULL AND s.status IN ('in_review', 'approved', 'rejected', 'expired')))
                    ) n ON true) f) g)`;

/** SQL: the whole bank of the driver `driverId` (a column reference, may be null) is approved. */
export const bankIsApprovedSql = (driverId: RawBuilder<unknown>) => sql<boolean>`EXISTS (SELECT 1 FROM ${bankFactsSql(driverId)} bf WHERE bf.state = 'approved')`;

/** AdminBankReview of each driver, one query for a page. */
export async function bankReviewsOf(ex: Executor, driverIds: readonly string[]): Promise<Map<string, AdminBankReview>> {
  const ids = [...new Set(driverIds)];
  if (ids.length === 0) return new Map();
  const { rows } = await sql<{ id: string; state: BankState; statement: StatementState; last4: string | null }>`
    SELECT d.driver_id AS id, bf.state, bf.statement, bf.last4 FROM drivers d CROSS JOIN LATERAL ${bankFactsSql(sql.ref("d.driver_id"))} bf WHERE d.driver_id = ANY(${ids}::text[])`.execute(ex);
  return new Map(rows.map((r) => [r.id, { state: r.state, statement: r.statement, ...(r.last4 ? { last4: r.last4 } : {}) }]));
}
export async function bankReviewOf(ex: Executor, driverId: string): Promise<AdminBankReview> {
  return (await bankReviewsOf(ex, [driverId])).get(driverId) ?? { state: "none", statement: "none" };
}

/** The driver's row, locked: every change of the bank's state waits for the card job and for a payment by hand, and they for it. */
export async function lockBankOf(trx: Trx, driverId: string): Promise<void> {
  await trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", driverId).forUpdate().execute();
}
/** The decision no longer counts (another bank, another file, the statement rejected), in the change's own transaction. */
export async function endBankReview(trx: Trx, driverId: string, now: Date): Promise<void> {
  await trx.updateTable("driver_bank_reviews").set({ ended_at: now }).where("driver_id", "=", driverId).where("ended_at", "is", null).execute();
}

/* ---- the statement has no end date */

/**
 * The owner, 29 October 2026 (review.statementFile): the bank statement does not expire. An end date stored on it is read
 * nowhere, and one stored as expired is the clear (approved) statement it was; what is stored stays. Every reader of a
 * document's status or end date goes through here. Any other document: as stored.
 */
export function asRead<T extends { type: string; status: string; expires_at: Date | null }>(row: T): T {
  if (row.type !== BANK_STATEMENT) return row;
  return { ...row, status: row.status === "expired" ? "approved" : row.status, expires_at: null };
}

/* ---- what the driver may see of the statement */

/**
 * The status of the driver's own statement for the driver: never approved before the whole bank is, and with a newer file
 * the status of that one. Any other document: as stored.
 */
export function shownStatus(row: { type: string; status: string }, renewalStatus: string | undefined, review: AdminBankReview | undefined): string {
  if (row.type !== BANK_STATEMENT) return row.status;
  if (renewalStatus !== undefined) return renewalStatus;
  return row.status === "approved" && review?.state !== "approved" ? "in_review" : row.status;
}
