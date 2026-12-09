-- movera: no-transaction
-- v0.18.209 (contract.json#moveraCredit; Lane B job 1, Rules plan/LANE-B-JOB1-STEPS-S2.md; ships OFF): a rider discount
-- paid by Movera on a pay-in-car trip is credited to the driver as one earnings entry of the new kind movera_credit.
-- Additive only (Rule 21): two nullable trip columns, the kind added to the CHECK (swapped as in 0101: ADD … NOT VALID +
-- VALIDATE, each its own statement, Rule 46), two partial unique indexes built CONCURRENTLY (at most one credit and one
-- reversal per trip), one nullable KPI column. Every statement re-runs safely.
-- trips.movera_credit_minor: the credit fixed when the trip starts (NULL = not fixed yet, 0 = none).
ALTER TABLE trips ADD COLUMN IF NOT EXISTS movera_credit_minor bigint;
-- trips.movera_credit_reversed_at: set once by the one opposite entry (refund, dispute, fraud).
ALTER TABLE trips ADD COLUMN IF NOT EXISTS movera_credit_reversed_at timestamptz;

ALTER TABLE earnings_entries DROP CONSTRAINT IF EXISTS earnings_entries_kind_check;
ALTER TABLE earnings_entries ADD CONSTRAINT earnings_entries_kind_check
  CHECK (kind IN ('trip', 'pickup_pay', 'fee_share', 'adjustment', 'tip', 'bonus', 'paid_to_movera', 'movera_credit')) NOT VALID;
ALTER TABLE earnings_entries VALIDATE CONSTRAINT earnings_entries_kind_check;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS earnings_movera_credit_once ON earnings_entries (trip_id) WHERE kind = 'movera_credit' AND amount_minor > 0;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS earnings_movera_credit_reversal_once ON earnings_entries (trip_id) WHERE kind = 'movera_credit' AND amount_minor < 0;

-- KpiDay.promotionCost of a summarized day (NULL on rows summed before this migration: the field is then absent).
ALTER TABLE kpi_days ADD COLUMN IF NOT EXISTS promotion_cost_minor bigint;

-- undo: (only while no movera_credit row exists)
-- ALTER TABLE kpi_days DROP COLUMN IF EXISTS promotion_cost_minor;
-- DROP INDEX CONCURRENTLY IF EXISTS earnings_movera_credit_reversal_once;
-- DROP INDEX CONCURRENTLY IF EXISTS earnings_movera_credit_once;
-- ALTER TABLE earnings_entries DROP CONSTRAINT IF EXISTS earnings_entries_kind_check;
-- ALTER TABLE earnings_entries ADD CONSTRAINT earnings_entries_kind_check CHECK (kind IN ('trip', 'pickup_pay', 'fee_share', 'adjustment', 'tip', 'bonus', 'paid_to_movera')) NOT VALID;
-- ALTER TABLE trips DROP COLUMN IF EXISTS movera_credit_reversed_at;
-- ALTER TABLE trips DROP COLUMN IF EXISTS movera_credit_minor;
