-- movera: no-transaction
-- P1 step 5 (owner Q8 2026-12-16; contract v0.18.226 finish.refund.reasons): the admin picks why a trip refund is made;
-- only driver_fault takes the driver's share (from the next payout). reason_code is NULL on older refunds and on a refund
-- from an older admin panel without fromDriver; driver_share_minor is the share taken (0 when none);
-- trips.driver_refund_taken_minor is the sum of those shares on the trip.
-- Additive only (Rule 21, Rule 46): two new columns (a constant default: no table rewrite on Postgres 11+) and a CHECK
-- added NOT VALID, committed before its VALIDATE (light lock); dropped first, so a start that stopped half-way runs the
-- file again safely.
ALTER TABLE refunds ADD COLUMN IF NOT EXISTS reason_code text;
ALTER TABLE refunds ADD COLUMN IF NOT EXISTS driver_share_minor bigint NOT NULL DEFAULT 0;
-- Fable A': the earnings entry of the take-back, so the driver's payout week shows it as its own line (NULL on older refunds).
ALTER TABLE refunds ADD COLUMN IF NOT EXISTS driver_entry_id text;
-- Fable R3: the trip's total taken back for refunds (the driver's view explains part of "Changed by Movera" with it).
ALTER TABLE trips ADD COLUMN IF NOT EXISTS driver_refund_taken_minor bigint NOT NULL DEFAULT 0;
ALTER TABLE refunds DROP CONSTRAINT IF EXISTS refunds_reason_code_check;
ALTER TABLE refunds ADD CONSTRAINT refunds_reason_code_check CHECK (reason_code IN ('driver_fault', 'movera_fault', 'goodwill')) NOT VALID;
ALTER TABLE refunds VALIDATE CONSTRAINT refunds_reason_code_check;

-- undo:
-- ALTER TABLE refunds DROP CONSTRAINT IF EXISTS refunds_reason_code_check;
-- ALTER TABLE trips DROP COLUMN IF EXISTS driver_refund_taken_minor;
-- ALTER TABLE refunds DROP COLUMN IF EXISTS driver_entry_id;
-- ALTER TABLE refunds DROP COLUMN IF EXISTS driver_share_minor;
-- ALTER TABLE refunds DROP COLUMN IF EXISTS reason_code;
