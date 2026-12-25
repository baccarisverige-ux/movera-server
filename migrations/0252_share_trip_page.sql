-- The shared trip page (contract.json#shareTrip.ridePage; owner 2026-12-26 "Approved"). Additive only (Rule 21): four
-- columns on trip_shares, no index, nothing rewritten (a constant default needs no table rewrite).
-- shows_route:  the rider was told that the route, the drop-off and an early end are shown. Older links: false.
-- stopped_at:   the ride ended early with the rider in the car (only for a zone that shows it).
-- stop_fix_at:  when the car's last position was measured; the place itself stays in trip_locations only.
-- stop_address: only while the zone's stopAddress setting is on; cleared after 6 hours.
ALTER TABLE trip_shares
  ADD COLUMN IF NOT EXISTS shows_route boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS stopped_at timestamptz,
  ADD COLUMN IF NOT EXISTS stop_fix_at timestamptz,
  ADD COLUMN IF NOT EXISTS stop_address text;

-- undo: (Rule 21: only with the owner's OK)
-- ALTER TABLE trip_shares DROP COLUMN IF EXISTS stop_address, DROP COLUMN IF EXISTS stop_fix_at, DROP COLUMN IF EXISTS stopped_at, DROP COLUMN IF EXISTS shows_route;
