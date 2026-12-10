-- map-cars-snap (contract note docs/contract-notes/map-cars-snap.md): the Google Roads nearestRoads calls of the rider
-- map's free cars, per America/Los_Angeles day (Google's quota day) and country, so CountryRules.riderNearby.snapToRoads
-- .dailyCallCap holds across every server copy. Its own table: Roads is not the Routes budget (google_route_calls_daily).
-- Additive only (Rule 21, Rule 46): a new table, nothing existing is locked or changed.
CREATE TABLE IF NOT EXISTS google_road_snap_calls_daily (
  day date NOT NULL,
  country text NOT NULL,
  calls integer NOT NULL DEFAULT 0,
  PRIMARY KEY (day, country)
);
-- The nearest road point of a 25 m cell of the map (one row per cell, refreshed each time slot; shared by every server copy,
-- kept through restarts). Geography only:
-- the cell key, its time slot and the nearest road point Google gave for the cell's centre (NULL = no road near). No
-- driver, car, rider or real position is ever stored here.
CREATE TABLE IF NOT EXISTS road_snap_cells (
  cell text PRIMARY KEY,
  slot integer NOT NULL,
  lat double precision,
  lng double precision,
  updated_at timestamptz NOT NULL
);
-- undo: (Rule 21: only with the owner's OK, the counts would be lost)
-- DROP TABLE IF EXISTS road_snap_cells;
-- DROP TABLE IF EXISTS google_road_snap_calls_daily;
