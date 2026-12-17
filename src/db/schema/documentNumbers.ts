/** v0.18.226 (contract.json#documentNumbers, migrations 0210 / 0211): licence number history and the admin's ticks. */
import type { ColumnType, Generated } from "kysely";

export interface FleetLicenceNumberHistoryTable {
  history_id: Generated<string>;
  fleet_id: string;
  licence_number: ColumnType<string | null, string | null | undefined, string | null>;
  source: "document_review" | "admin_edit";
  document_id: ColumnType<string | null, string | null | undefined, string | null>;
  reason: ColumnType<string | null, string | null | undefined, string | null>;
  set_by: string;
  set_at: ColumnType<Date, Date | string, Date | string>;
  erased: ColumnType<boolean, boolean | undefined, boolean>;
}

export interface DocumentConfirmationsTable {
  document_id: string;
  field: "org_number" | "plate";
  value_confirmed: string;
  confirmed_by: string;
  confirmed_at: ColumnType<Date, Date | string, Date | string>;
}
