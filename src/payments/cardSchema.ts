import type { ColumnType } from "kysely";

/** Migration 0172 (contract.json#cardPayments, v0.18.223): the card + Apple Pay tables. Stripe ids, brand, last 4 only. */
type Money = ColumnType<string, number | string, number | string>;
type At = ColumnType<Date, Date, Date>;
type MaybeAt = ColumnType<Date | null, Date | null | undefined, Date | null>;

export interface RiderStripeCustomersTable { rider_id: string; customer_id: string; created_at: At }
export interface RiderCardsTable { payment_method_id: string; rider_id: string; brand: string; last4: string; created_at: At; removed_at: MaybeAt; consent_text: ColumnType<string | null, string | null | undefined, string | null>; consent_at: MaybeAt; exp_month: ColumnType<number | null, number | null | undefined, number | null>; exp_year: ColumnType<number | null, number | null | undefined, number | null> }
export interface RiderCardDebtsTable {
  debt_id: string;
  rider_id: string;
  trip_id: string;
  currency: string;
  amount_minor: Money;
  payment_method_id: string | null;
  retries: ColumnType<number, number | undefined, number>;
  next_retry_at: MaybeAt;
  // v0.18.230 (contract.json#debtWallet.erasedRider, migration 0214): + written_off (an erased rider's debt, by the card job).
  status: "open" | "next_payment" | "disputed" | "paid" | "waived" | "written_off";
  paid_by: ColumnType<string | null, string | null | undefined, string | null>;
  paid_intent_id: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: At;
  paid_at: MaybeAt;
  // v0.18.228 (contract.json#debtWallet, migration 0198): the last try, why the daily tries stopped, who paused it.
  last_try_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  stop_reason: ColumnType<string | null, string | null | undefined, string | null>;
  last_decline_code: ColumnType<string | null, string | null | undefined, string | null>;
  disputed_reason: ColumnType<string | null, string | null | undefined, string | null>;
  disputed_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  disputed_by: ColumnType<string | null, string | null | undefined, string | null>;
  // v0.18.230 (migration 0214): when and by whom the debt was written off ('system:erased_rider'); kept if a late try pays it.
  written_off_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  written_off_by: ColumnType<string | null, string | null | undefined, string | null>;
}
/** v0.18.228 (contract.json#debtWallet.tries, migration 0198): one row per counted try of a card debt. */
export interface RiderCardDebtTriesTable {
  debt_id: string;
  n: number;
  kind: "daily" | "next_ride" | "pay_now";
  payment_method_id: string | null;
  off_session: boolean;
  result: "paid" | "declined" | "action_required";
  decline_code: string | null;
  advice_code: string | null;
  op_key: string;
  at: At;
}
export interface DriverPayoutAccountsTable { driver_id: string; account_id: string; status: "pending" | "active"; created_at: At; updated_at: At }
export interface CardTransfersTable { payout_id: string; driver_id: string; account_id: string; transfer_id: string; currency: string; amount_minor: Money; reversed_minor: ColumnType<string, number | string | undefined, number | string>; created_at: At }
export interface CardDisputesTable { dispute_id: string; trip_id: string | null; payment_intent_id: string; currency: string; amount_minor: Money; reason: string | null; status: string; evidence: ColumnType<unknown, string, string>; clawed_back_minor: ColumnType<string, number | string | undefined, number | string>; created_at: At; closed_at: MaybeAt }
export interface CardAlertsTable { alert_key: string; zone_id: string | null; trip_id: string | null; driver_id: string | null; title: string; detail: string | null; created_at: At; solved_at: MaybeAt; solved_by: ColumnType<string | null, string | null | undefined, string | null> }

export interface CardOpsTable { op_key: string; kind: string; ref_id: string; status: "pending" | "done" | "declined"; stripe_id: string | null; result: ColumnType<unknown, string | null | undefined, string | null>; payload: ColumnType<unknown, string | null | undefined, string | null>; created_at: At; done_at: MaybeAt; lease_until: ColumnType<Date | null, Date | null | undefined, Date | null>; refusals: ColumnType<number | null, number | null | undefined, number | null> }
export interface CardTransferItemsTable { payout_id: string; trip_id: string; driver_id: string; currency: string; amount_minor: Money; held: ColumnType<boolean, boolean | undefined, boolean>; forfeited_minor: ColumnType<string, number | string | undefined, number | string>; hold_reason: ColumnType<"dispute" | "unsettled" | null, "dispute" | "unsettled" | null | undefined, "dispute" | "unsettled" | null>; outcome: ColumnType<"released" | "forfeited" | null, "released" | "forfeited" | null | undefined, "released" | "forfeited" | null>; release_transfer_id: ColumnType<string | null, string | null | undefined, string | null>; released_at: MaybeAt; created_at: At }
export interface CardJobFailuresTable { ref_id: string; tries: number; next_try_at: At; last_error: string | null; updated_at: At }
export interface TripCardHoldsTable { payment_intent_id: string; trip_id: string; change_id: string; amount_minor: Money; hold_expires_at: At; status: "held" | "to_release" | "captured" | "released" | "taken_outside"; captured_minor: ColumnType<string, number | string | undefined, number | string>; created_at: At }
export interface CardDisputeAdjustmentsTable { dispute_id: string; driver_id: string; trip_id: string; currency: string; held_kept_minor: Money; payout_line_minor: Money; reason: string; created_at: At; entry_id: ColumnType<string | null, string | null | undefined, string | null>; held_payout_id: ColumnType<string | null, string | null | undefined, string | null> }
/* Migration 0174 (contract v0.18.225 driverPayoutDetails.disputes): entry_id = the earnings entry of the payout line part, held_payout_id = the payout whose transfer held the kept share. */

declare module "../db/schema.js" {
  interface Database {
    rider_stripe_customers: RiderStripeCustomersTable;
    rider_cards: RiderCardsTable;
    rider_card_debts: RiderCardDebtsTable;
    rider_card_debt_tries: RiderCardDebtTriesTable;
    driver_payout_accounts: DriverPayoutAccountsTable;
    card_transfers: CardTransfersTable;
    card_disputes: CardDisputesTable;
    card_alerts: CardAlertsTable;
    card_ops: CardOpsTable;
    card_transfer_items: CardTransferItemsTable;
    card_job_failures: CardJobFailuresTable;
    trip_card_holds: TripCardHoldsTable;
    card_dispute_adjustments: CardDisputeAdjustmentsTable;
  }
}
