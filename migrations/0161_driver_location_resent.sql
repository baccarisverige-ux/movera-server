-- v0.18.218 (contract.json#staleFix; owner "A: stay visible", default 20 min): a driver app in the background on a phone that
-- stands still sends its last position again, now marked with GeoFix.resentAt. Two nullable columns on driver_locations:
-- resent_at   = the phone's clock at the re-send (NULL = a newly measured position, or an app that does not send it);
-- stale_until = until when this re-sent position of a car that stands still counts for nearby cars and dispatch
--               (measured_at + CountryRules.staleFixMaxMinutes, worked out at the write; NULL = the 300 s rule only).
-- Additive only (Rule 21): nullable columns without a default; no rewrite, no lock on a busy table (Rule 46). No index:
-- every read that uses them already reads the row through driver_locations_zone or the primary key.
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS resent_at timestamptz;
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS stale_until timestamptz;
-- undo:
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS stale_until;
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS resent_at;
