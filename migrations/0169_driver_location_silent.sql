-- Numbered 0169 on purpose: 0162-0168 are taken by other open drafts (0162 Movera credit #376 ... 0168 #374).
-- v0.18.220 (contract.json#silentWhileOnline): a driver who closes the app while online stops sending positions. Three
-- nullable columns on driver_locations, written with every stored position (the zone's settings are read then, so no
-- read of them is needed where drivers are looked up):
-- silent_after    = received_at + DriverAppConfig.offers.autoOffline.silentExcludeSeconds (default 35): from this moment
--                   he is left out of nearby cars and dispatch until the next position arrives. NULL (a row from before
--                   this migration) = the 120 s rule of before.
-- silent_push_due = received_at + silentPushSeconds (default 75): when the one "still online" push is due.
-- silent_push_at  = when that push was sent; a later received_at starts a new silence (the push may be sent again).
-- Additive only (Rule 21): nullable columns without a default; no rewrite, no lock on a busy table (Rule 46). No index:
-- the push job reads online drivers through the drivers_online index, the other reads already have the row.
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS silent_after timestamptz;
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS silent_push_due timestamptz;
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS silent_push_at timestamptz;
-- undo:
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS silent_push_at;
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS silent_push_due;
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS silent_after;
