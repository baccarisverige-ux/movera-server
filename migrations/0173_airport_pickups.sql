-- v0.18.224 (contract.json#airportPickup, AIRPORT-TERMINAL, owner 2026-12-14): an airport's terminal pickup points and
-- airlines, edited in the admin Airports page. One row per airport (the IATA code of its airport zone), the document as
-- JSON. Additive only (Rule 21): one new table; nothing else changes. 0172 is taken by the card draft. Re-runs safely.
CREATE TABLE IF NOT EXISTS airport_pickups (
  airport_id text PRIMARY KEY,
  document jsonb NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  version integer NOT NULL,
  updated_at timestamptz NOT NULL,
  updated_by text
);

-- undo:
-- DROP TABLE IF EXISTS airport_pickups;
