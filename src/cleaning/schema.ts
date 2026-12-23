import type { ColumnType } from "kysely";

/** Migration 0229 (contract.json#cleaningClaims, v0.18.259): the cleaning fee claims and their sealed photos. */
type Minor = ColumnType<string, number | string, number | string>;
type MaybeMinor = ColumnType<string | null, number | string | null | undefined, number | string | null>;
type At = ColumnType<Date, Date, Date>;
type MaybeAt = ColumnType<Date | null, Date | null | undefined, Date | null>;
type MaybeText = ColumnType<string | null, string | null | undefined, string | null>;

export type CleaningClaimState = "asked" | "refused" | "approved" | "paid" | "disagreed" | "no_answer" | "upheld";

export interface CleaningClaimsTable {
  claim_id: string;
  trip_id: string;
  driver_id: string;
  rider_id: string;
  zone_id: string;
  currency: string;
  state: CleaningClaimState;
  amount_asked_minor: Minor;
  amount_approved_minor: MaybeMinor;
  words: string;
  rider_words: MaybeText;
  admin_note: MaybeText;
  asked_at: At;
  decided_at: MaybeAt;
  first_approved_at: MaybeAt;
  answer_by: MaybeAt;
  paid_at: MaybeAt;
  paid_intent_id: MaybeText;
}
export interface CleaningClaimPhotosTable {
  photo_id: string;
  claim_id: string;
  n: number;
  media_type: "image/jpeg" | "image/png" | "image/heic";
  file_size: number;
  key_id: string;
  iv: Buffer;
  tag: Buffer;
  ciphertext: Buffer;
}

declare module "../db/schema.js" {
  interface Database {
    cleaning_claims: CleaningClaimsTable;
    cleaning_claim_photos: CleaningClaimPhotosTable;
  }
}
