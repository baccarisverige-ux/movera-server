-- ND-1 (contract.json#driverOnlineTime, v0.18.309): how long a driver was online, per quarter hour, for GET /driver/earnings.
-- The running quarter hour is added up in the driver's driver_locations row (written by every position anyway); a finished
-- one is one row here, at most four per hour and driver online. src/drivers/onlineTime.ts. The moment this step ran is when
-- the counting began.
-- Additive only (Rule 21): one new table, two NULL columns and one with a constant default (no table rewrite, Rule 46).
CREATE TABLE IF NOT EXISTS driver_online_quarters (
  driver_id text NOT NULL,
  quarter timestamptz NOT NULL,
  online_ms integer NOT NULL,
  PRIMARY KEY (driver_id, quarter)
);
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS online_quarter timestamptz;
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS online_ms integer NOT NULL DEFAULT 0;
ALTER TABLE driver_locations ADD COLUMN IF NOT EXISTS online_counted_at timestamptz;
-- undo:
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS online_counted_at;
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS online_ms;
-- ALTER TABLE driver_locations DROP COLUMN IF EXISTS online_quarter;
-- DROP TABLE IF EXISTS driver_online_quarters;
