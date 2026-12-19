-- Fable fix plan step 12, owner Q4 2026-12-16 (contract v0.18.226, contract.json#payoutHold.bankChange): a driver's
-- Stripe Connect bank account change pauses his payouts for some hours (admin setting, default 72). Separate from the
-- manual hold (drivers.payout_hold_*): the timer only ever ends a bank hold.
-- Additive only (Rule 21, Rule 46): four new tables, nothing changes in an existing one; IF NOT EXISTS, so it runs again
-- safely. The Stripe fingerprint is never shown or logged; the driver's erase removes it (accounts/deletion.ts).

-- The external accounts (bank accounts / debit cards) Stripe told us of, per Connect account.
CREATE TABLE IF NOT EXISTS driver_bank_accounts (
  account_id   text NOT NULL,              -- acct_... (driver_payout_accounts.account_id)
  external_id  text NOT NULL,              -- ba_... / card_...
  driver_id    text NOT NULL,
  currency     char(3) NOT NULL,
  fingerprint  text,                       -- Stripe's; NULL when Stripe gives none (then last4 + bank name compare)
  last4        char(4) NOT NULL,
  bank_name    text,
  is_default   boolean NOT NULL DEFAULT false,
  removed_at   timestamptz,
  updated_at   timestamptz NOT NULL,
  PRIMARY KEY (account_id, external_id)
);
CREATE INDEX IF NOT EXISTS driver_bank_accounts_driver ON driver_bank_accounts (driver_id);

-- One row per bank change pause. It runs while until > now and released_at is null.
CREATE TABLE IF NOT EXISTS driver_bank_holds (
  hold_id        bigserial PRIMARY KEY,
  driver_id      text NOT NULL,
  since          timestamptz NOT NULL,
  until          timestamptz NOT NULL,
  event_id       text NOT NULL UNIQUE,     -- the Stripe event that started it (once per event)
  currency       char(3) NOT NULL,
  old_last4      char(4),                  -- NULL: first bank on an active account
  new_last4      char(4) NOT NULL,
  bank_name      text,
  released_at    timestamptz,
  released_by    text,
  release_reason text
);
CREATE INDEX IF NOT EXISTS driver_bank_holds_driver ON driver_bank_holds (driver_id, until DESC);

-- The driver's notices of a bank change (SMS / e-mail), with their send state; retried by the card job (3 tries).
CREATE TABLE IF NOT EXISTS bank_change_notices (
  notice_id   bigserial PRIMARY KEY,
  hold_id     bigint NOT NULL REFERENCES driver_bank_holds (hold_id),
  driver_id   text NOT NULL,
  channel     text NOT NULL CHECK (channel IN ('sms', 'email')),
  to_address  text NOT NULL,
  subject     text NOT NULL DEFAULT '',
  text        text NOT NULL,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  tries       integer NOT NULL DEFAULT 0 CHECK (tries >= 0),
  last_error  text,
  created_at  timestamptz NOT NULL,
  sent_at     timestamptz
);
CREATE INDEX IF NOT EXISTS bank_change_notices_open ON bank_change_notices (status, tries) WHERE status <> 'sent';

-- The admin setting (one row; missing = the contract default 72 hours; 0 = off).
CREATE TABLE IF NOT EXISTS bank_change_settings (
  id          smallint PRIMARY KEY CHECK (id = 1),
  hours       integer NOT NULL CHECK (hours BETWEEN 0 AND 168),
  updated_at  timestamptz NOT NULL,
  updated_by  text
);

-- undo:
-- DROP TABLE IF EXISTS bank_change_settings;
-- DROP TABLE IF EXISTS bank_change_notices;
-- DROP TABLE IF EXISTS driver_bank_holds;
-- DROP TABLE IF EXISTS driver_bank_accounts;
