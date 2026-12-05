-- v0.18.204 (contract.json#sentryTest.testCap; Fable post-merge review of v0.18.201, owner 2026-12-05): one admin test press
-- reaches at most 3 switch answers per app. Per app the number of switch answers that already carried the current test id;
-- a new press resets it to 0. Additive only (Rule 21): defaulted columns on the one-row table; no rewrite, no lock on a busy table (Rule 46).
ALTER TABLE sentry_settings ADD COLUMN IF NOT EXISTS rider_test_hits integer NOT NULL DEFAULT 0;
ALTER TABLE sentry_settings ADD COLUMN IF NOT EXISTS driver_test_hits integer NOT NULL DEFAULT 0;
ALTER TABLE sentry_settings ADD COLUMN IF NOT EXISTS admin_test_hits integer NOT NULL DEFAULT 0;
-- undo:
-- ALTER TABLE sentry_settings DROP COLUMN IF EXISTS rider_test_hits, DROP COLUMN IF EXISTS driver_test_hits, DROP COLUMN IF EXISTS admin_test_hits;
