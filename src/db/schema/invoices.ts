/** v0.18.226 (migration 0186, contract.json#sellerDetails.invoice): seller snapshots, invoice settings, invoices. */
import type { ColumnType } from "kysely";
import type { Timestamp } from "./common.js";

type J = ColumnType<unknown, string, string>;
type JN = ColumnType<unknown, string | null | undefined, string | null>;

export interface TripSellerSnapshotsTable {
  trip_id: string;
  seller_type: "fleet" | "movera" | "none";
  seller_id: string | null;
  seller: JN;
  vehicle: JN;
  category_label: string | null;
  route: J;
  distance_meters: number | null;
  duration_seconds: number | null;
  recipient: J;
  lines: J;
  picked_up: ColumnType<boolean, boolean | undefined, boolean>;
  fee: JN;
  payment: J;
  currency: string;
  country: string;
  ride_day: ColumnType<Date, string, string>;
  created_at: Timestamp;
}

export interface InvoiceSettingsTable {
  country: string;
  vat_rate_pct: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  line_rules: ColumnType<unknown, string | undefined, string>;
  exempt_text: JN;
  on_behalf_on: ColumnType<boolean, boolean | undefined, boolean>;
  on_behalf_text: JN;
  invoice_retention_years: number | null;
  platform_retention_years: number | null;
  version: ColumnType<number, number | undefined, number>;
  updated_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  updated_by: string | null;
}

export interface SellerInvoiceSequencesTable {
  seller_id: string;
  prefix: string;
  last_number: number;
}

export interface RideInvoicesTable {
  invoice_id: string;
  trip_id: string;
  seller_id: string;
  number: string;
  issued_at: Timestamp;
  data: J;
  created_by: string;
}

export interface RideCreditNotesTable {
  credit_note_id: string;
  invoice_id: string;
  refund_id: string;
  number: string;
  issued_at: Timestamp;
  data: J;
}
