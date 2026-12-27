-- movera: no-transaction
-- LOC-5 + LOC-9 (contract.json#sendAge, v0.18.267 / v0.18.269; the boss's location decision 2026-12-24 11:42 UTC): a wide
-- position (accuracy over the server's one number, 100 m, or 0 = unknown from an app that sends its age) is HEARD but is not the car's place.
-- driver_locations keeps the car's last GOOD place in its place columns (lat, lng, measured_at, heading, zone_id, ...) and
--   heard_at       the newest position heard, wide or not, on the server's clock (received - GeoFix.ageAtSendMs); NULL when
--                  the app sent no age. Never the age of the place.
--   wide           the newest position heard is wide (accuracy holds its width).
--   good_at        when the last good place was the car's place, on the server's clock; NULL = none yet, or a row from
--                  before this step (then received_at counts, as before).
--   good_accuracy  that place's own width.
--   heard_lat, heard_lng, heard_measured_at, heard_zone_id: the newest position heard, wide or not (its place, its time by
--                  the phone's date, its zone). Read ONLY to make offers (owner 26 Dec: a driver with only rough places keeps
--                  getting offers, and the offer's distance and pickup pay come from his newest rough place, as before this
--                  step); never by the price, the trip's events, the arrival or the driven distance. NULL = a row from before.
-- trip_locations.no_width: true = a position with no known width from an app that sends its age: never an exact point of the
--   driven path. NULL = every other one, and every row from before this step.
-- Additive only (Rule 21): eight NULL columns and one with a constant default (no table rewrite, no long lock, Rule 46),
-- each statement on its own (IF NOT EXISTS, so it runs again safely), and one partial index built CONCURRENTLY: the drivers
-- whose newest position is wide, by the zone of that position, so the nearby reads for offers stay on an index.
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS heard_at timestamptz;
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS wide boolean NOT NULL DEFAULT false;
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS good_at timestamptz;
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS good_accuracy double precision;
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS heard_lat double precision;
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS heard_lng double precision;
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS heard_measured_at timestamptz;
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS heard_zone_id text;
ALTER TABLE trip_locations ADD COLUMN IF NOT EXISTS no_width boolean;
CREATE INDEX CONCURRENTLY IF NOT EXISTS driver_locations_heard_zone ON driver_locations (heard_zone_id, received_at DESC) WHERE wide;
-- undo:
-- DROP INDEX CONCURRENTLY IF EXISTS driver_locations_heard_zone;
-- ALTER TABLE trip_locations DROP COLUMN IF EXISTS no_width;
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS heard_zone_id;
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS heard_measured_at;
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS heard_lng;
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS heard_lat;
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS good_accuracy;
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS good_at;
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS wide;
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS heard_at;
