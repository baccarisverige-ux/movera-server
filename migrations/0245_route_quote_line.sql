-- v0.18.307 (contract.json#offerRouteLine): the road a changed route was priced on, kept with the price, so the ride has
-- its new road when the change is made. Safe to run twice; nullable, no default, no rewrite of the table.
ALTER TABLE route_quotes ADD COLUMN IF NOT EXISTS route_polyline text;
-- undo:
-- ALTER TABLE route_quotes DROP COLUMN IF EXISTS route_polyline;
