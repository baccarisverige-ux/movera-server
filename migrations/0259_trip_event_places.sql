-- movera: no-transaction
-- The car's places in the trip events follow the trip trace's 30 days (contract.json#liveDrivers.traceKeepDays). The
-- hourly clean-up (src/jobs/housekeeping.ts, cleanup_trip_event_places) finds the events that still hold one through this
-- index, oldest first, and never reads the whole table. An event leaves the index when its place is emptied, so the index
-- holds the last 30 days only. Built CONCURRENTLY (rides go on), IF NOT EXISTS (runs again safely).
CREATE INDEX CONCURRENTLY IF NOT EXISTS trip_events_places ON trip_events (occurred_at) WHERE kind = 'location' AND (location IS NOT NULL OR eta ? 'legRoute');

-- undo:
-- DROP INDEX CONCURRENTLY IF EXISTS trip_events_places;
