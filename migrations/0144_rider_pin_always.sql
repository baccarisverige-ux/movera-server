-- v0.18.175 (contract.json#pinPerZone.riderChoice; owner 2026-11-28 "Rider also can chose pin from his account"):
-- the rider's own "PIN on all my rides" switch. A constant default (Postgres 11+ adds it without a table rewrite);
-- no backfill (every rider starts off).
ALTER TABLE riders ADD COLUMN IF NOT EXISTS pin_always boolean NOT NULL DEFAULT false;
-- undo: (Rule 21: only with the owner's OK, the riders' choices would be lost)
-- ALTER TABLE riders DROP COLUMN IF EXISTS pin_always;
