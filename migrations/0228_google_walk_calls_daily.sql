-- Owner decision 180 + L condition (leading session 2026-12-23 13:44): the rider's walk to the pickup has its OWN daily
-- count of Google Routes calls, apart from google_route_calls_daily (prices and road lines), so walks can never use the
-- driver's road-line share. One row per America/Los_Angeles day (Google's quota day); the limit is a server setting
-- (GOOGLE_WALKS_PER_DAY, default in maps/googleWalk.ts). A new table only: nothing else is read or changed.
CREATE TABLE IF NOT EXISTS google_walk_calls_daily (
  day   date PRIMARY KEY,
  calls integer NOT NULL DEFAULT 0 CHECK (calls >= 0)
);

-- undo:
-- DROP TABLE IF EXISTS google_walk_calls_daily;
