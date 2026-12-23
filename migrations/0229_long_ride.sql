-- movera: no-transaction
-- v0.18.236 (contract.json#longRide, plan job 21): a ride that gets much longer than booked. Additive only (Rule 21,
-- Rule 46): nullable columns without a default (no table rewrite) and one partial index built CONCURRENTLY.
-- trips.long_ride: the one question (or, in mode measure, the one count) of the ride; null = never. One row per ride.
ALTER TABLE trips ADD COLUMN IF NOT EXISTS long_ride jsonb;
-- When the car was first seen off its route with the rider on board. Told to the admin only.
ALTER TABLE trips ADD COLUMN IF NOT EXISTS left_route_at timestamptz;
-- After a route change with the rider on board: the ride as it stood then (so far + the way left), which "longer" is
-- measured from. {} = waits for the first map answer; null = no such change, the plan itself counts.
ALTER TABLE trips ADD COLUMN IF NOT EXISTS long_ride_plan jsonb;
-- Where the road of a route-change price came from (google / osrm / estimate): an estimate is no plan to measure against.
ALTER TABLE route_quotes ADD COLUMN IF NOT EXISTS route_source text;
-- GET /admin/long-rides, newest first.
CREATE INDEX CONCURRENTLY IF NOT EXISTS trips_long_ride_idx ON trips ((long_ride->>'askedAt') DESC, trip_id DESC) WHERE long_ride IS NOT NULL;

-- undo:
-- DROP INDEX CONCURRENTLY IF EXISTS trips_long_ride_idx;
-- ALTER TABLE route_quotes DROP COLUMN IF EXISTS route_source;
-- ALTER TABLE trips DROP COLUMN IF EXISTS long_ride_plan;
-- ALTER TABLE trips DROP COLUMN IF EXISTS left_route_at;
-- ALTER TABLE trips DROP COLUMN IF EXISTS long_ride;
