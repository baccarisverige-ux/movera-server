import type { ColumnType } from "kysely";

/** Migration 0196 (payment screens D-1, P2b foundations): the rider's default payment method per profile. */
type At = ColumnType<Date, Date, Date>;

export interface RiderPaymentDefaultsTable {
  rider_id: string;
  profile: "personal" | "business";
  method: string;
  /** The saved card (rider_cards.payment_method_id) for method 'card', else null. */
  payment_method_id: string | null;
  updated_at: At;
}

declare module "../db/schema.js" {
  interface Database {
    rider_payment_defaults: RiderPaymentDefaultsTable;
  }
}
