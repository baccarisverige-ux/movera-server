-- v0.18.205 (contract.json#guestBooking; Fable guest booking step 2): the guest a rider booked for (a ride for someone
-- else). One nullable column on trips (a booked ride is the same row, so it carries over when it becomes a trip). NULL =
-- a ride for the account holder. Set once at POST /trips, never changed; cleared when the account is erased.
-- Additive only (Rule 21): a nullable column without a default; no rewrite, no lock on a busy table (Rule 46).
ALTER TABLE trips ADD COLUMN IF NOT EXISTS guest_name text;
-- undo:
-- ALTER TABLE trips DROP COLUMN IF EXISTS guest_name;
