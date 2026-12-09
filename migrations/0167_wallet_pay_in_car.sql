-- movera: no-transaction
-- Rider wallet on pay-in-car trips (Rules plan/WALLET-STEPS-S2.md b1; stacked on Lane B 0162; ships OFF): the wallet part
-- of a pay-in-car trip is credited to the driver as Movera credit — a second movera_credit entry with source wallet.
-- Additive (Rule 21): one nullable column (NULL = discount, the 0162 meaning), and the two "once per trip" indexes of 0162
-- widened to once per trip AND source: the new ones are built CONCURRENTLY first, then the 0162 ones are dropped
-- CONCURRENTLY and the new ones take their names (each its own statement, Rule 46). Every statement re-runs safely (a
-- re-run builds the new index again, drops the renamed one and renames again: the same end state).
ALTER TABLE earnings_entries ADD COLUMN IF NOT EXISTS credit_source text;
ALTER TABLE earnings_entries DROP CONSTRAINT IF EXISTS earnings_entries_credit_source_check;
ALTER TABLE earnings_entries ADD CONSTRAINT earnings_entries_credit_source_check
  CHECK (credit_source IS NULL OR (kind = 'movera_credit' AND credit_source IN ('discount', 'wallet'))) NOT VALID;
ALTER TABLE earnings_entries VALIDATE CONSTRAINT earnings_entries_credit_source_check;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS earnings_movera_credit_source_once ON earnings_entries (trip_id, (coalesce(credit_source, 'discount'))) WHERE kind = 'movera_credit' AND amount_minor > 0;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS earnings_movera_credit_source_reversal_once ON earnings_entries (trip_id, (coalesce(credit_source, 'discount'))) WHERE kind = 'movera_credit' AND amount_minor < 0;
DROP INDEX CONCURRENTLY IF EXISTS earnings_movera_credit_once;
DROP INDEX CONCURRENTLY IF EXISTS earnings_movera_credit_reversal_once;
ALTER INDEX IF EXISTS earnings_movera_credit_source_once RENAME TO earnings_movera_credit_once;
ALTER INDEX IF EXISTS earnings_movera_credit_source_reversal_once RENAME TO earnings_movera_credit_reversal_once;

-- undo: (only while no movera_credit row with source wallet exists)
-- DROP INDEX CONCURRENTLY IF EXISTS earnings_movera_credit_once;
-- DROP INDEX CONCURRENTLY IF EXISTS earnings_movera_credit_reversal_once;
-- CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS earnings_movera_credit_once ON earnings_entries (trip_id) WHERE kind = 'movera_credit' AND amount_minor > 0;
-- CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS earnings_movera_credit_reversal_once ON earnings_entries (trip_id) WHERE kind = 'movera_credit' AND amount_minor < 0;
-- ALTER TABLE earnings_entries DROP CONSTRAINT IF EXISTS earnings_entries_credit_source_check;
-- ALTER TABLE earnings_entries DROP COLUMN IF EXISTS credit_source;
