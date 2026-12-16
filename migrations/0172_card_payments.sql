-- movera: no-transaction
-- v0.18.223 (contract.json#cardPayments; CARD-APPLEPAY, owner 2026-12-14, Stripe TEST mode): ride fares by card or
-- Apple Pay. Additive only (Rule 21): nullable columns on trips (no table rewrite) and new tables. Nothing is renamed or
-- dropped. trips_payment_method_check already takes card and apple_pay (migration 0045); google_pay is added below.
-- Only Stripe ids, the card's brand and last 4 digits are stored: never a card number, a CVC or a key.
-- Fable final review (Rule 46): no-transaction, so the two indexes on the live trips table are built CONCURRENTLY (no
-- table lock); every statement is IF NOT EXISTS / IF EXISTS, so a start that stopped half-way runs the file again safely.
-- (Never applied anywhere yet: main and the test server stop at 0170.)

-- The trip's card hold (manual-capture PaymentIntent) and its card state. trips.payment_status keeps the contract's
-- PaymentStatus values (authorized while held, captured, failed when a debt is left); card_state is the finer state.
ALTER TABLE trips ADD COLUMN IF NOT EXISTS payment_intent_id text;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS hold_amount_minor bigint;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS hold_expires_at timestamptz;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS card_state text;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS card_captured_minor bigint;
-- Deep audit H2 (settled funds): when the ride's card money is available in Movera's Stripe balance.
ALTER TABLE trips ADD COLUMN IF NOT EXISTS card_available_on timestamptz;
ALTER TABLE trips DROP CONSTRAINT IF EXISTS trips_card_state_check;
ALTER TABLE trips ADD CONSTRAINT trips_card_state_check CHECK (card_state IS NULL OR card_state IN ('held', 'captured', 'released', 'debt')) NOT VALID;
-- The sweep reads only trips that still hold money on a card.
CREATE INDEX CONCURRENTLY IF NOT EXISTS trips_card_held ON trips (hold_expires_at) WHERE card_state = 'held';
-- One trip per card hold (Fable money fix 3): two bookings can never claim the same 3-D Secure hold.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS trips_payment_intent_once ON trips (payment_intent_id) WHERE payment_intent_id IS NOT NULL;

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
  removed_at  timestamptz,
  -- Fable security 9: the standing agreement for off-session charges the rider accepted when saving the card.
  consent_text text,
  consent_at  timestamptz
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
-- v0.18.223 (cardPayments.payout): the weekly Stripe transfer pays an existing weekly payout row (payouts: fare minus
-- commission minus the cash the driver owes, one per driver, period and currency by payouts_weekly_once of 0025/0048).
-- One transfer per payout (the primary key keeps it once); reversed_minor = what refunds took back from it.
CREATE TABLE IF NOT EXISTS card_transfers (
  payout_id      text PRIMARY KEY REFERENCES payouts (payout_id),
  driver_id      text NOT NULL REFERENCES drivers (driver_id),
  account_id     text NOT NULL,
  transfer_id    text NOT NULL UNIQUE,
  currency       char(3) NOT NULL,
  amount_minor   bigint NOT NULL CHECK (amount_minor > 0),
  reversed_minor bigint NOT NULL DEFAULT 0 CHECK (reversed_minor >= 0),
  created_at     timestamptz NOT NULL
);

-- Fable security 3: card disputes (chargebacks) of ride fares, with the evidence pack built when Stripe opens them.
CREATE TABLE IF NOT EXISTS card_disputes (
  dispute_id   text PRIMARY KEY,
  trip_id      text REFERENCES trips (trip_id),
  payment_intent_id text NOT NULL,
  currency     char(3) NOT NULL,
  amount_minor bigint NOT NULL,
  reason       text,
  status       text NOT NULL,
  evidence     jsonb NOT NULL,
  clawed_back_minor bigint NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL,
  closed_at    timestamptz
);
-- Card money problems the admin must see (disputes, failed refunds, reversed or failed transfers, low platform
-- balance): served as payment_failed alerts until solved_at.
CREATE TABLE IF NOT EXISTS card_alerts (
  alert_key  text PRIMARY KEY,
  zone_id    text,
  trip_id    text,
  driver_id  text,
  title      text NOT NULL,
  detail     text,
  created_at timestamptz NOT NULL,
  solved_at  timestamptz
);
CREATE INDEX IF NOT EXISTS card_alerts_open ON card_alerts (created_at) WHERE solved_at IS NULL;

-- Fable deep audit C1 (outbox): every Stripe money call of the card job is written here FIRST (op_key = the Stripe
-- idempotency key), then sent, then its answer recorded. A run that dies after Stripe answered finds the row; a row
-- older than ~20 h (Stripe keeps keys 24 h) is checked against Stripe's real state before anything is sent again.
CREATE TABLE IF NOT EXISTS card_ops (
  op_key     text PRIMARY KEY,
  kind       text NOT NULL,
  ref_id     text NOT NULL,
  status     text NOT NULL CHECK (status IN ('pending', 'done', 'declined')),
  stripe_id  text,
  result     jsonb,
  payload    jsonb,
  created_at timestamptz NOT NULL,
  done_at    timestamptz
);
CREATE INDEX IF NOT EXISTS card_ops_pending ON card_ops (created_at) WHERE status = 'pending';

-- Fable deep audit H2: each driver transfer tied to its rides; a ride with an open dispute is held out (held) and sent
-- later when the dispute is won (release_transfer_id), or kept by Movera when it is lost (outcome forfeited).
CREATE TABLE IF NOT EXISTS card_transfer_items (
  payout_id    text NOT NULL REFERENCES payouts (payout_id),
  trip_id      text NOT NULL,
  driver_id    text NOT NULL,
  currency     char(3) NOT NULL,
  amount_minor bigint NOT NULL,
  held         boolean NOT NULL DEFAULT false,
  -- Owner 2026-12-14 (lost dispute = only the disputed amount): the part of a held share Movera keeps; the rest is sent.
  forfeited_minor bigint NOT NULL DEFAULT 0,
  hold_reason  text CHECK (hold_reason IN ('dispute', 'unsettled')),
  outcome      text CHECK (outcome IN ('released', 'forfeited')),
  release_transfer_id text,
  released_at  timestamptz,
  created_at   timestamptz NOT NULL,
  PRIMARY KEY (payout_id, trip_id)
);
CREATE INDEX IF NOT EXISTS card_transfer_items_trip ON card_transfer_items (trip_id);
CREATE INDEX IF NOT EXISTS card_transfer_items_held ON card_transfer_items (trip_id) WHERE held AND outcome IS NULL;

-- Back-off of the card job: an item (trip, debt, driver, held share) that keeps failing waits longer each time
-- (1 min doubling, at most 6 h) and raises one alert after 8 tries, so it never blocks the oldest-50 queue.
CREATE TABLE IF NOT EXISTS card_job_failures (
  ref_id      text PRIMARY KEY,
  tries       integer NOT NULL,
  next_try_at timestamptz NOT NULL,
  last_error  text,
  updated_at  timestamptz NOT NULL
);

-- Owner rule 2026-12-14 (route change on a card ride): a stop or new destination above the current hold gets an EXTRA
-- hold at once (its own PaymentIntent); at the end the holds are captured in order and the unused ones released.
-- status: held | to_release (the change was refused / withdrawn / expired; the job cancels it) | captured | released.
CREATE TABLE IF NOT EXISTS trip_card_holds (
  payment_intent_id text PRIMARY KEY,
  trip_id         text NOT NULL REFERENCES trips (trip_id),
  change_id       text NOT NULL,
  amount_minor    bigint NOT NULL CHECK (amount_minor > 0),
  hold_expires_at timestamptz NOT NULL,
  status          text NOT NULL CHECK (status IN ('held', 'to_release', 'captured', 'released')),
  captured_minor  bigint NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS trip_card_holds_trip ON trip_card_holds (trip_id);
CREATE INDEX IF NOT EXISTS trip_card_holds_release ON trip_card_holds (created_at) WHERE status = 'to_release';

-- Owner 2026-12-14: a lost dispute takes from the driver ONLY his share of the disputed amount; this names the line
-- (reason + trip) so the driver Wallet can show it ("Other"). One per dispute.
CREATE TABLE IF NOT EXISTS card_dispute_adjustments (
  dispute_id   text PRIMARY KEY,
  driver_id    text NOT NULL,
  trip_id      text NOT NULL,
  currency     char(3) NOT NULL,
  held_kept_minor bigint NOT NULL,
  payout_line_minor bigint NOT NULL,
  reason       text NOT NULL,
  created_at   timestamptz NOT NULL
);

-- DROP TABLE IF EXISTS card_dispute_adjustments; DROP TABLE IF EXISTS trip_card_holds; DROP TABLE IF EXISTS card_job_failures; DROP TABLE IF EXISTS card_transfer_items; DROP TABLE IF EXISTS card_ops;

-- Owner 2026-12-14 (cardPayments.googlePay): Google Pay is back; trips.payment_method also takes google_pay (only widened).
ALTER TABLE trips DROP CONSTRAINT IF EXISTS trips_payment_method_check;
ALTER TABLE trips ADD CONSTRAINT trips_payment_method_check CHECK (payment_method IN ('card', 'apple_pay', 'google_pay', 'cash', 'wallet')) NOT VALID;
ALTER TABLE trips VALIDATE CONSTRAINT trips_payment_method_check;
-- Undo: ALTER TABLE trips DROP CONSTRAINT trips_payment_method_check;
--   ALTER TABLE trips ADD CONSTRAINT trips_payment_method_check CHECK (payment_method IN ('card', 'apple_pay', 'cash', 'wallet'));

-- DROP TABLE IF EXISTS card_alerts; DROP TABLE IF EXISTS card_disputes; DROP TABLE IF EXISTS card_transfers;
-- DROP TABLE IF EXISTS driver_payout_accounts; DROP TABLE IF EXISTS rider_card_debts; DROP TABLE IF EXISTS rider_cards;
-- DROP TABLE IF EXISTS rider_stripe_customers; DROP INDEX CONCURRENTLY IF EXISTS trips_card_held; DROP INDEX CONCURRENTLY IF EXISTS trips_payment_intent_once;
-- ALTER TABLE trips DROP CONSTRAINT IF EXISTS trips_card_state_check;
-- ALTER TABLE trips DROP COLUMN IF EXISTS card_available_on, DROP COLUMN IF EXISTS card_captured_minor, DROP COLUMN IF EXISTS card_state,
--   DROP COLUMN IF EXISTS hold_expires_at, DROP COLUMN IF EXISTS hold_amount_minor, DROP COLUMN IF EXISTS payment_intent_id;
