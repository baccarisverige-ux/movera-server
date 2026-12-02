-- v0.18.194 round 4 (route-eta-2026-12-01; owner "More Google calls", 8 re-routes PER TRIP; contract.json#routeEtaEverywhere.reroutes):
-- the trip's re-route count, kept for the WHOLE trip (boarding and a driver change rebuild trips.eta_route, so the
-- count cannot live in it). Additive only (Rule 21): one new column, default 0.
ALTER TABLE trips ADD COLUMN IF NOT EXISTS route_reroutes integer NOT NULL DEFAULT 0;
-- undo: (Rule 21: only with the owner's OK, the trips' re-route counts would be lost)
-- ALTER TABLE trips DROP COLUMN IF EXISTS route_reroutes;
