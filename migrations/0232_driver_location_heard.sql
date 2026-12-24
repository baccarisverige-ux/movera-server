-- LOC-9 (contract.json#sendAge, v0.18.267; the boss's location decision 2026-12-24 11:42 UTC): the driver's stored position
-- also keeps WHEN THE PLACE WAS HEARD on the server's clock (received time minus GeoFix.ageAtSendMs; NULL when the app sent
-- no age: an older app, whose age is then not trusted for a decision) and whether it is WIDE (accuracy over the server's
-- one number, 100 m). Additive only (Rule 21): two columns, a NULL one and one with a constant default (no table rewrite,
-- no long lock, Rule 46).
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS heard_at timestamptz;
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS wide boolean NOT NULL DEFAULT false;
-- undo:
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS wide;
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS heard_at;
