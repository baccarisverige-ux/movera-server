-- movera: no-transaction
-- v0.18.222 (contract.json#pickupLock; owner 2026-12-13 "Lower price but 300 m circle"): a quote row keeps the batch it
-- was made in (the quotes one POST /quotes answer made together) and, when its price came from a pickup lock, the ROOT
-- quote of that lock, so a chain of pin moves always measures from the first pickup and keeps the first expiry.
-- Additive only (Rule 21): three nullable columns (no table rewrite) and one partial index built CONCURRENTLY (Rule 46).
-- Rows made before this migration have neither: such a quote, named as a lock root, stands alone (its own category
-- only); all of them expire within 300 s of the deploy anyway. Re-runs safely (IF NOT EXISTS).
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS batch_id text;
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS lock_root_id text;
-- The surge end the quote showed (Quote.surge.until, as shown), so a kept price shows the root's surge exactly.
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS surge_until text;
-- 2026-12-14 (contract.json#pickupLock.circle.quoteField, owner order: a 300 m circle on Set pickup): the radius of the
-- quote's own circle, resolved when it was made (0 = off). POST /trips books the same quote at a pin moved within it.
-- Null (a quote made before this migration) = off: booked exactly as before.
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS pickup_lock_meters integer;
CREATE INDEX CONCURRENTLY IF NOT EXISTS quotes_batch ON quotes (batch_id) WHERE batch_id IS NOT NULL;

-- undo:
-- DROP INDEX CONCURRENTLY IF EXISTS quotes_batch;
-- ALTER TABLE quotes DROP COLUMN IF EXISTS pickup_lock_meters;
-- ALTER TABLE quotes DROP COLUMN IF EXISTS surge_until;
-- ALTER TABLE quotes DROP COLUMN IF EXISTS lock_root_id;
-- ALTER TABLE quotes DROP COLUMN IF EXISTS batch_id;
