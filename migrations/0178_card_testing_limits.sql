-- Fable security H2 / fix plan step 4, owner Q1 2026-12-16 (contract v0.18.226, contract.json#cardPayments.cardTestingLimits):
-- refused card attempts per rider are counted in the database (one count for every server copy), a rider over the
-- limits is blocked from card methods for a while, and the three numbers are an admin setting (one row).
-- Additive only (Rule 21, Rule 46): three new tables, nothing changes in an existing one; IF NOT EXISTS, so it runs
-- again safely. No card number, Stripe message or another customer's payment method is ever stored here.
CREATE TABLE IF NOT EXISTS card_attempt_failures (
  failure_id  bigserial PRIMARY KEY,
  rider_id    text NOT NULL,
  at          timestamptz NOT NULL,
  -- where the refusal came from (contract cardTestingLimits.storage)
  source      text NOT NULL CHECK (source IN ('setup_failed', 'card_save', 'hold', 'switch', 'route_change', 'reconfirm', 'adopt', 'wallet_check')),
  -- the Stripe event id of a setup_intent.setup_failed (counted once per event); null otherwise
  event_id    text,
  -- Fable step 1 M1: 'pending' = reserved before its Stripe call (in flight; counts against the limits for 2 minutes),
  -- 'refused' = a refused attempt. A pending row is removed when Stripe answers without a refusal.
  state       text NOT NULL DEFAULT 'refused' CHECK (state IN ('pending', 'refused'))
);
CREATE INDEX IF NOT EXISTS card_attempt_failures_rider ON card_attempt_failures (rider_id, at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS card_attempt_failures_event ON card_attempt_failures (rider_id, event_id) WHERE event_id IS NOT NULL;

-- One row per block. A block runs while until > now and cleared_at is null; an admin Unblock sets cleared_at.
CREATE TABLE IF NOT EXISTS card_attempt_blocks (
  block_id     bigserial PRIMARY KEY,
  rider_id     text NOT NULL,
  blocked_at   timestamptz NOT NULL,
  until        timestamptz NOT NULL,
  cleared_at   timestamptz,
  cleared_by   text,
  clear_reason text
);
CREATE INDEX IF NOT EXISTS card_attempt_blocks_rider ON card_attempt_blocks (rider_id, until DESC);

-- The admin setting (one row; missing = the contract defaults 3 / 10 / 24).
CREATE TABLE IF NOT EXISTS card_limit_settings (
  id          smallint PRIMARY KEY CHECK (id = 1),
  per_hour    integer NOT NULL CHECK (per_hour BETWEEN 1 AND 20),
  per_day     integer NOT NULL CHECK (per_day BETWEEN 1 AND 100),
  block_hours integer NOT NULL CHECK (block_hours BETWEEN 1 AND 168),
  updated_at  timestamptz NOT NULL,
  updated_by  text
);

-- undo:
-- DROP TABLE IF EXISTS card_limit_settings;
-- DROP TABLE IF EXISTS card_attempt_blocks;
-- DROP TABLE IF EXISTS card_attempt_failures;
