-- v0.18.186 (contract.json#upgradeWhileSearching; owner 2026-11-29 "Everything now"): upgrade while searching.
-- Additive only (Rule 21): nullable columns with no default (no rewrite).
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS upgrade_for_trip_id text;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS upgraded_from_category_id text;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS upgraded_at timestamptz;
-- undo:
-- ALTER TABLE trips DROP COLUMN IF EXISTS upgraded_at;
-- ALTER TABLE trips DROP COLUMN IF EXISTS upgraded_from_category_id;
-- ALTER TABLE quotes DROP COLUMN IF EXISTS upgrade_for_trip_id;
