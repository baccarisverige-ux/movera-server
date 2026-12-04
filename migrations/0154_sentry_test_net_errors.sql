-- v0.18.201 (contract.json#sentryTest; owner 2026-12-04, Rules plan/sentry-check-2026-12-04.md): per app the
-- "Send network errors" setting (default off) and the newest one-shot Sentry test request (id + time; 10 minutes).
-- Additive only (Rule 21): new nullable / defaulted columns on the one-row table; no rewrite, no lock on a busy table (Rule 46).
ALTER TABLE sentry_settings ADD COLUMN IF NOT EXISTS rider_net_errors boolean NOT NULL DEFAULT false;
ALTER TABLE sentry_settings ADD COLUMN IF NOT EXISTS driver_net_errors boolean NOT NULL DEFAULT false;
ALTER TABLE sentry_settings ADD COLUMN IF NOT EXISTS admin_net_errors boolean NOT NULL DEFAULT false;
ALTER TABLE sentry_settings ADD COLUMN IF NOT EXISTS rider_test_id text;
ALTER TABLE sentry_settings ADD COLUMN IF NOT EXISTS rider_test_at timestamptz;
ALTER TABLE sentry_settings ADD COLUMN IF NOT EXISTS driver_test_id text;
ALTER TABLE sentry_settings ADD COLUMN IF NOT EXISTS driver_test_at timestamptz;
ALTER TABLE sentry_settings ADD COLUMN IF NOT EXISTS admin_test_id text;
ALTER TABLE sentry_settings ADD COLUMN IF NOT EXISTS admin_test_at timestamptz;
-- undo:
-- ALTER TABLE sentry_settings DROP COLUMN IF EXISTS rider_net_errors, DROP COLUMN IF EXISTS driver_net_errors, DROP COLUMN IF EXISTS admin_net_errors,
--   DROP COLUMN IF EXISTS rider_test_id, DROP COLUMN IF EXISTS rider_test_at, DROP COLUMN IF EXISTS driver_test_id, DROP COLUMN IF EXISTS driver_test_at,
--   DROP COLUMN IF EXISTS admin_test_id, DROP COLUMN IF EXISTS admin_test_at;
