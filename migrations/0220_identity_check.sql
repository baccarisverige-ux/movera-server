-- "Verify your identity" (owner 2026-12-22, job 33 package 2): the live face check behind a switch per country, OFF until
-- an admin turns it on (no row = off). Two new tables, nothing else changes (Rule 21, Rule 46). There is deliberately
-- no column for a picture, a score or the phone's token: only the turns asked and the outcome are kept. IF NOT EXISTS, so the file runs again safely.
CREATE TABLE IF NOT EXISTS identity_check_settings (
  country    text PRIMARY KEY CHECK (country ~ '^[A-Z]{2}$'),
  enabled    boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL,
  updated_by text NOT NULL
);

CREATE TABLE IF NOT EXISTS identity_sessions (
  session_id          text PRIMARY KEY CHECK (session_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  driver_id           text NOT NULL REFERENCES drivers (driver_id),
  provider            text NOT NULL,
  provider_session_id text NOT NULL,
  -- The turns asked, in the order the server picked, and until when.
  steps               text[] NOT NULL,
  expires_at          timestamptz NOT NULL,
  -- NULL = started, no answer yet.
  result              text CHECK (result IN ('ready', 'retry', 'sent_to_support')),
  -- Set when a person must look: the scan is ready, or it went to support.
  review_reason       text CHECK (review_reason IN ('scan_ready', 'three_failures', 'no_attestation')),
  -- The live face did not match the profile photo: that photo went back to review.
  photo_to_review     boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL,
  -- Set by the one upload that is sent to the judge; empty again when the judge gave no answer.
  judging_at          timestamptz,
  finished_at         timestamptz,
  CHECK ((result IS NULL) = (finished_at IS NULL)),
  CHECK ((review_reason IS NOT NULL) = (result IS NOT NULL AND result <> 'retry'))
);
CREATE INDEX IF NOT EXISTS identity_sessions_driver ON identity_sessions (driver_id, created_at);
CREATE INDEX IF NOT EXISTS identity_sessions_review ON identity_sessions (session_id) WHERE review_reason IS NOT NULL;

-- undo:
-- DROP TABLE IF EXISTS identity_sessions;
-- DROP TABLE IF EXISTS identity_check_settings;
