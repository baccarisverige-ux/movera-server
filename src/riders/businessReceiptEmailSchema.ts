import type { ColumnType } from "kysely";

/** Migration 0195 (payment screens D-5, owner 2026-12-15 pictures 9a–9g): a Business rider's verified work e-mail. */
type At = ColumnType<Date, Date, Date>;

export interface RiderBusinessReceiptEmailsTable { rider_id: string; email: string; verified_at: At; updated_at: At }
export interface RiderBusinessReceiptEmailChallengesTable {
  challenge_id: string;
  rider_id: string;
  email: string;
  /** sha256 of the lower-cased address: the per-address limits count by it. */
  email_sha256: string;
  /** sha256 of `<challenge_id>:<code>`; the code itself is never stored. */
  code_sha256: string;
  attempts: ColumnType<number, number | undefined, number>;
  delivery: "sending" | "sent" | "pending_provider";
  expires_at: At;
  created_at: At;
}

declare module "../db/schema.js" {
  interface Database {
    rider_business_receipt_emails: RiderBusinessReceiptEmailsTable;
    rider_business_receipt_email_challenges: RiderBusinessReceiptEmailChallengesTable;
  }
}
