import type { ColumnType } from "kysely";

/** Migration 0172 (contract.json#cardPayments, v0.18.223): the card + Apple Pay tables. Stripe ids, brand, last 4 only. */
type Money = ColumnType<string, number | string, number | string>;
type At = ColumnType<Date, Date, Date>;
type MaybeAt = ColumnType<Date | null, Date | null | undefined, Date | null>;

export interface RiderStripeCustomersTable { rider_id: string; customer_id: string; created_at: At }
export interface RiderCardsTable { payment_method_id: string; rider_id: string; brand: string; last4: string; created_at: At; removed_at: MaybeAt }
export interface RiderCardDebtsTable {
  debt_id: string;
  rider_id: string;
  trip_id: string;
  currency: string;
  amount_minor: Money;
  payment_method_id: string | null;
  retries: ColumnType<number, number | undefined, number>;
  next_retry_at: MaybeAt;
  status: "open" | "next_payment" | "paid";
  paid_by: ColumnType<string | null, string | null | undefined, string | null>;
  paid_intent_id: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: At;
  paid_at: MaybeAt;
}
export interface DriverPayoutAccountsTable { driver_id: string; account_id: string; status: "pending" | "active"; created_at: At; updated_at: At }
export interface DriverCardLedgerTable { entry_id: string; driver_id: string; trip_id: string; kind: "earning" | "refund"; currency: string; amount_minor: Money; payout_id: ColumnType<string | null, string | null | undefined, string | null>; created_at: At }
export interface CardPayoutsTable { payout_id: string; driver_id: string; currency: string; period_start: At; gross_minor: Money; owes_netted_minor: Money; amount_minor: Money; transfer_id: ColumnType<string | null, string | null | undefined, string | null>; created_at: At }
export interface CardPayoutTripsTable { payout_id: string; trip_id: string; amount_minor: Money; reversed_at: MaybeAt }

declare module "../db/schema.js" {
  interface Database {
    rider_stripe_customers: RiderStripeCustomersTable;
    rider_cards: RiderCardsTable;
    rider_card_debts: RiderCardDebtsTable;
    driver_payout_accounts: DriverPayoutAccountsTable;
    driver_card_ledger: DriverCardLedgerTable;
    card_payouts: CardPayoutsTable;
    card_payout_trips: CardPayoutTripsTable;
  }
}
