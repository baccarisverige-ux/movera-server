-- v0.18.223 (contract.json#cardPayments; CARD-APPLEPAY, owner 2026-12-14, Stripe TEST mode): ride fares by card or
-- Apple Pay. Additive only (Rule 21): nullable columns on trips (no table rewrite) and new tables. Nothing is renamed or
-- dropped. trips_payment_method_check already takes card and apple_pay (migration 0045), so it is not touched here.
-- Only Stripe ids, the card's brand and last 4 digits are stored: never a card number, a CVC or a key.

-- The trip's card hold (manual-capture PaymentIntent) and its card state. trips.payment_status keeps the contract's
-- PaymentStatus values (authorized while held, captured, failed when a debt is left); card_state is the finer state.
ALTER TABLE trips ADD COLUMN IF NOT EXISTS payment_intent_id text;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS hold_amount_minor bigint;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS hold_expires_at timestamptz;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS card_state text;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS card_captured_minor bigint;
ALTER TABLE trips DROP CONSTRAINT IF EXISTS trips_card_state_check;
ALTER TABLE trips ADD CONSTRAINT trips_card_state_check CHECK (card_state IS NULL OR card_state IN ('held', 'captured', 'released', 'debt')) NOT VALID;
-- The sweep reads only trips that still hold money on a card.
CREATE INDEX IF NOT EXISTS trips_card_held ON trips (hold_expires_at) WHERE card_state = 'held';

-- One Stripe customer per rider (saved cards live on it at Stripe).
CREATE TABLE IF NOT EXISTS rider_stripe_customers (
  rider_id    text PRIMARY KEY REFERENCES riders (rider_id),
  customer_id text NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL
);
-- Saved cards: Stripe PaymentMethod id, brand and last 4 only. removed_at = the rider removed it (the row is kept).
CREATE TABLE IF NOT EXISTS rider_cards (
  payment_method_id text PRIMARY KEY,
  rider_id    text NOT NULL REFERENCES riders (rider_id),
  brand       text NOT NULL,
  last4       char(4) NOT NULL CHECK (last4 ~ '^[0-9]{4}$'),
  created_at  timestamptz NOT NULL,
  removed_at  timestamptz
);
CREATE INDEX IF NOT EXISTS rider_cards_rider ON rider_cards (rider_id) WHERE removed_at IS NULL;

-- Card debts (cardPayments.debt + debtNoBlock): never part of the wallet balance, so never counted in maxRiderDebt.
CREATE TABLE IF NOT EXISTS rider_card_debts (
  debt_id       text PRIMARY KEY,
  rider_id      text NOT NULL REFERENCES riders (rider_id),
  trip_id       text NOT NULL REFERENCES trips (trip_id),
  currency      char(3) NOT NULL,
  amount_minor  bigint NOT NULL CHECK (amount_minor > 0),
  payment_method_id text,
  retries       integer NOT NULL DEFAULT 0 CHECK (retries >= 0),
  next_retry_at timestamptz,
  status        text NOT NULL CHECK (status IN ('open', 'next_payment', 'paid')),
  paid_by       text,
  paid_intent_id text,
  created_at    timestamptz NOT NULL,
  paid_at       timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS rider_card_debts_one_per_trip ON rider_card_debts (trip_id);
CREATE INDEX IF NOT EXISTS rider_card_debts_due ON rider_card_debts (next_retry_at) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS rider_card_debts_rider ON rider_card_debts (rider_id) WHERE status <> 'paid';

-- The driver's Stripe Connect Express account (payout account).
CREATE TABLE IF NOT EXISTS driver_payout_accounts (
  driver_id   text PRIMARY KEY REFERENCES drivers (driver_id),
  account_id  text NOT NULL UNIQUE,
  status      text NOT NULL CHECK (status IN ('pending', 'active')),
  created_at  timestamptz NOT NULL,
  updated_at  timestamptz NOT NULL
);
-- The driver's share of each card ride (fare minus commission), and its reversal on a refund. payout_id null = not paid
-- out yet: the held balance of a driver without an active account.
CREATE TABLE IF NOT EXISTS driver_card_ledger (
  entry_id     text PRIMARY KEY,
  driver_id    text NOT NULL REFERENCES drivers (driver_id),
  trip_id      text NOT NULL REFERENCES trips (trip_id),
  kind         text NOT NULL CHECK (kind IN ('earning', 'refund')),
  currency     char(3) NOT NULL,
  amount_minor bigint NOT NULL,
  payout_id    text,
  created_at   timestamptz NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS driver_card_ledger_once ON driver_card_ledger (trip_id, kind);
CREATE INDEX IF NOT EXISTS driver_card_ledger_unpaid ON driver_card_ledger (driver_id, currency) WHERE payout_id IS NULL;
-- Weekly card payouts (Stripe transfers). One per driver, week and currency (the payouts_weekly_once rule of 0025/0048).
CREATE TABLE IF NOT EXISTS card_payouts (
  payout_id     text PRIMARY KEY,
  driver_id     text NOT NULL REFERENCES drivers (driver_id),
  currency      char(3) NOT NULL,
  period_start  timestamptz NOT NULL,
  gross_minor   bigint NOT NULL,
  owes_netted_minor bigint NOT NULL DEFAULT 0 CHECK (owes_netted_minor >= 0),
  amount_minor  bigint NOT NULL CHECK (amount_minor >= 0),
  transfer_id   text,
  created_at    timestamptz NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS card_payouts_weekly_once ON card_payouts (driver_id, period_start, currency);
-- Each ride's own transfer part, so a refund can reverse that ride's part of the transfer.
CREATE TABLE IF NOT EXISTS card_payout_trips (
  payout_id    text NOT NULL REFERENCES card_payouts (payout_id),
  trip_id      text NOT NULL REFERENCES trips (trip_id),
  amount_minor bigint NOT NULL,
  reversed_at  timestamptz,
  PRIMARY KEY (payout_id, trip_id)
);

-- undo:
-- DROP TABLE IF EXISTS card_payout_trips; DROP TABLE IF EXISTS card_payouts; DROP TABLE IF EXISTS driver_card_ledger;
-- DROP TABLE IF EXISTS driver_payout_accounts; DROP TABLE IF EXISTS rider_card_debts; DROP TABLE IF EXISTS rider_cards;
-- DROP TABLE IF EXISTS rider_stripe_customers; DROP INDEX IF EXISTS trips_card_held;
-- ALTER TABLE trips DROP CONSTRAINT IF EXISTS trips_card_state_check;
-- ALTER TABLE trips DROP COLUMN IF EXISTS card_captured_minor, DROP COLUMN IF EXISTS card_state,
--   DROP COLUMN IF EXISTS hold_expires_at, DROP COLUMN IF EXISTS hold_amount_minor, DROP COLUMN IF EXISTS payment_intent_id;
