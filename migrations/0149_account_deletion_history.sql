-- v0.18.188 (contract.json#deletionFollowUp.reactivation; owner 2026-11-29 "a driver who deleted his account can
-- REACTIVATE it within the 30 days"): one row per deletion that was undone by a sign-in in the window, so Admin ›
-- Deleted accounts can show "Reactivated on <date>" after deletion_requested_at is cleared. Additive only (Rule 21).
CREATE TABLE IF NOT EXISTS account_deletion_history (
  history_id text PRIMARY KEY,
  account_kind text NOT NULL CHECK (account_kind IN ('rider', 'driver')),
  account_id text NOT NULL,
  requested_at timestamptz NOT NULL,
  reactivated_at timestamptz NOT NULL,
  ticket_id text
);
CREATE INDEX IF NOT EXISTS account_deletion_history_account ON account_deletion_history (account_kind, account_id);
CREATE INDEX IF NOT EXISTS account_deletion_history_requested ON account_deletion_history (requested_at DESC);
-- undo: (Rule 21: only with the owner's OK, the reactivation history rows would be lost)
-- DROP INDEX IF EXISTS account_deletion_history_requested;
-- DROP INDEX IF EXISTS account_deletion_history_account;
-- DROP TABLE IF EXISTS account_deletion_history;
