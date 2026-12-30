/** Fees, earnings, payouts, wallets and refunds. */
import type { ColumnType, Generated } from "kysely";
import type { Timestamp } from "./common.js";

export interface RiderFeesTable {
  trip_id: string;
  rider_id: string;
  kind: "cancel" | "no_show";
  currency: string;
  amount_minor: ColumnType<string, number | string, number | string>;
  status: "owed" | "paid" | "waived" | "refunded";
  carried_by: string | null;
  created_at: Timestamp;
  settled_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** S5 J8 (migration 0101): J8 settled this fee in the wallet (debt_paid, a correction, credit); false = an old copy did. */
  settled_in_wallet: ColumnType<boolean, boolean | undefined, boolean>;
}

export interface EarningsEntriesTable {
  entry_id: string;
  driver_id: string;
  trip_id: string | null;
  // v0.18.259 (contract.json#cleaningClaims.money, migration 0231): + cleaning_fee, the driver's whole paid cleaning fee.
  kind: "trip" | "pickup_pay" | "fee_share" | "adjustment" | "tip" | "bonus" | "paid_to_movera" | "movera_credit" | "cleaning_fee";
  currency: string;
  amount_minor: ColumnType<string, number | string, number | string>;
  gross_minor: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  commission_minor: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  cash_minor: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  at: Timestamp;
  /** contract v0.9.0 §16: the payout that paid this entry (never two). */
  payout_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** v0.18.110 BQ-V44 (migration 0110): the bonus campaign this entry pays (kind bonus, trip_id NULL); unique per driver. */
  bonus_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** L-COMPANY-PAY (0230): the company the driver drove for when this was earned (a member, not its owner); null = none. */
  earned_fleet_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** L-COMPANY-PAY (0230): the payee stamped when written: the company of a member who is not its owner; null = own. */
  payee_fleet_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0230: a member's pay-in-car ride with a wallet part: his own net share (the fee on his cash, as a debt); the rest of the net is the company's. Null = all follows the payee. */
  own_net_minor: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  /** 0230: false = written before the stamp existed (today's way, never split). */
  payee_stamped: ColumnType<boolean, boolean | undefined, boolean>;
}

/** contract v0.9.0 §16 (migration 0022). */
export interface PayoutsTable {
  payout_id: string;
  driver_id: string;
  zone_id: string | null;
  currency: string;
  amount_minor: ColumnType<string, number | string, number | string>;
  lines: ColumnType<unknown, string, string>;
  trip_count: number;
  source: "weekly" | "manual";
  /** v0.18.39 A2 (owner Q4): pending_approval = a manual country's run waiting for an admin. */
  status: ColumnType<"pending" | "pending_approval" | "paid", "pending" | "pending_approval" | "paid" | undefined, "pending" | "pending_approval" | "paid">;
  approved_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  approved_by: ColumnType<string | null, string | null | undefined, string | null>;
  period_start: Timestamp;
  period_end: Timestamp;
  note: string | null;
  created_by: string | null;
  created_at: Timestamp;
  paid_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  paid_by: ColumnType<string | null, string | null | undefined, string | null>;
  /** v0.18.95 BQ-M26 (0109): { admin, driver } Payout.summary frozen when marked paid; null while unpaid. */
  paid_summary: ColumnType<unknown, string | null | undefined, string | null>;
  /** L-COMPANY-PAY (0230): the company this payout's money belongs to (split payouts); null = the driver's own. */
  payee_fleet_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0230: made from stamped entries, split per payee; false = today's way. */
  payee_split: ColumnType<boolean, boolean | undefined, boolean>;
  /** 0.18.343 (0257, debtModel.driverOwes.netting): the part settled against what he owed when paid by hand; null = none. */
  settled_debt_minor: ColumnType<string | null, number | string | null | undefined, number | string | null>;
}

export interface WalletEntriesTable {
  entry_id: string;
  rider_id: string;
  kind: "topup" | "charge" | "refund" | "payout" | "adjustment" | "fee" | "debt_paid" | "card_debt_paid";
  currency: string;
  amount_minor: ColumnType<string, number | string, number | string>;
  trip_id: string | null;
  at: Timestamp;
}

export interface RefundsTable {
  refund_id: string;
  trip_id: string;
  rider_id: string;
  currency: string;
  amount_minor: ColumnType<string, number | string, number | string>;
  reason: string;
  status: "pending_approval" | "done" | "rejected";
  approval_id: string | null;
  from_driver: Generated<boolean>;
  destination: "wallet" | "swish" | "bank" | "card" | null;
  /** v0.18.226 finish.refund.reasons (migration 0184): null on older refunds. */
  reason_code: "driver_fault" | "movera_fault" | "goodwill" | null;
  driver_share_minor: ColumnType<string, number | string | undefined, number | string>;
  driver_entry_id: string | null;
  payout_to: ColumnType<unknown, string | null | undefined, string | null>;
  payout_status: "pending" | "paid" | null;
  paid_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  paid_by: string | null;
  created_by: string;
  created_at: Timestamp;
  /** Migration 0223 (plan job 13): its Stripe refunds name it; the part of another refund the card could not take. */
  card_tracked: Generated<boolean>;
  split_of: ColumnType<string | null, string | null | undefined, string | null>;
}

/** v0.18.209 (contract.json#moveraCredit.receiptNumber; migration 0170): the running receipt number per country and year. */
export interface ReceiptSequencesTable {
  country: string;
  year: number;
  last_number: ColumnType<string, number | string | undefined, number | string>;
}
