-- movera: no-transaction
-- W1-15 (contract.json#driverHome.performance): the base of the cancellation rate holds the booked rides a driver took from
-- the list. Every dispatch round reads them for all its drivers; trips_driver_last (0091) gave every ride of the window.
-- Booked rides only, by driver and the moment he took it: a small index. Rule 46: built CONCURRENTLY, additive.
CREATE INDEX CONCURRENTLY IF NOT EXISTS trips_driver_booked ON trips (driver_id, accepted_at) WHERE kind = 'scheduled' AND driver_id IS NOT NULL;

-- undo:
-- DROP INDEX CONCURRENTLY IF EXISTS trips_driver_booked;
