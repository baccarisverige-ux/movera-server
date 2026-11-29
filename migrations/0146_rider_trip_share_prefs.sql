-- v0.18.185 (contract.json#shareTripV3.preferences; owner 2026-11-29 "Dela resestatus switches cannot stay on"):
-- the rider's Säkerhet › Dela resestatus switches, kept on the server (Rider.safety.tripShare / tripShareAuto).
-- Constant defaults (Postgres 11+ adds them without a table rewrite); no backfill (every rider starts off).
ALTER TABLE riders ADD COLUMN IF NOT EXISTS trip_share_on boolean NOT NULL DEFAULT false;
ALTER TABLE riders ADD COLUMN IF NOT EXISTS trip_share_auto boolean NOT NULL DEFAULT false;
-- undo: (Rule 21: only with the owner's OK, the riders' choices would be lost)
-- ALTER TABLE riders DROP COLUMN IF EXISTS trip_share_auto;
-- ALTER TABLE riders DROP COLUMN IF EXISTS trip_share_on;
