-- v0.18.203 (contract.json#sentryTest.testCap; Fable post-merge review of v0.18.201, owner 2026-12-05): one admin test press
-- reaches at most 10 DISTINCT callers per app. Per app the hashed caller keys (like the switch rate limit) that already got the
-- current test id; a new press empties it. Additive only (Rule 21): defaulted columns on the one-row table; no rewrite, no lock on a busy table (Rule 46).
ALTER TABLE sentry_settings ADD COLUMN IF NOT EXISTS rider_test_callers text[] NOT NULL DEFAULT '{}';
ALTER TABLE sentry_settings ADD COLUMN IF NOT EXISTS driver_test_callers text[] NOT NULL DEFAULT '{}';
ALTER TABLE sentry_settings ADD COLUMN IF NOT EXISTS admin_test_callers text[] NOT NULL DEFAULT '{}';
-- undo:
-- ALTER TABLE sentry_settings DROP COLUMN IF EXISTS rider_test_callers, DROP COLUMN IF EXISTS driver_test_callers, DROP COLUMN IF EXISTS admin_test_callers;
