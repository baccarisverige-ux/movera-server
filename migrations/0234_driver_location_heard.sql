-- LOC-5 + LOC-9 (contract.json#sendAge, v0.18.267 / v0.18.269; the boss's location decision 2026-12-24 11:42 UTC): a wide
-- position (accuracy over the server's one number, 100 m, or 0 = unknown from an app that sends its age) is HEARD but is not the car's place.
-- driver_locations keeps the car's last GOOD place in its place columns (lat, lng, measured_at, heading, zone_id, ...) and
--   heard_at       the newest position heard, wide or not, on the server's clock (received - GeoFix.ageAtSendMs); NULL when
--                  the app sent no age. Never the age of the place.
--   wide           the newest position heard is wide (accuracy holds its width).
--   good_at        when the last good place was the car's place, on the server's clock; NULL = none yet, or a row from
--                  before this step (then received_at counts, as before).
--   good_accuracy  that place's own width.
-- trip_locations.no_width: true = a position with no known width from an app that sends its age: never an exact point of the
--   driven path. NULL = every other one, and every row from before this step.
-- Additive only (Rule 21): four NULL columns and one with a constant default (no table rewrite, no long lock, Rule 46).
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS heard_at timestamptz;
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS wide boolean NOT NULL DEFAULT false;
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS good_at timestamptz;
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS good_accuracy double precision;
ALTER TABLE trip_locations ADD COLUMN IF NOT EXISTS no_width boolean;
-- undo:
-- ALTER TABLE trip_locations DROP COLUMN IF EXISTS no_width;
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS good_accuracy;
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS good_at;
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS wide;
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS heard_at;
