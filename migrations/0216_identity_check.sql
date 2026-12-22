-- "Verify your identity" (owner 2026-12-22, job 33 package 2): the live face check behind a switch per country, OFF until
-- an admin turns it on (no row = off). Two new tables, nothing else changes (Rule 21, Rule 46). There is deliberately
-- no column for a picture, a score or a reason: only the outcome is kept. IF NOT EXISTS, so the file runs again safely.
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
  -- NULL = started, no answer yet.
  result              text CHECK (result IN ('passed', 'retry', 'sent_to_support')),
  -- The live face did not match the profile photo: that photo went back to review.
  photo_to_review     boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL,
  finished_at         timestamptz,
  CHECK ((result IS NULL) = (finished_at IS NULL))
);
CREATE INDEX IF NOT EXISTS identity_sessions_driver ON identity_sessions (driver_id, created_at);
CREATE INDEX IF NOT EXISTS identity_sessions_support ON identity_sessions (session_id) WHERE result = 'sent_to_support';

-- undo:
-- DROP TABLE IF EXISTS identity_sessions;
-- DROP TABLE IF EXISTS identity_check_settings;
