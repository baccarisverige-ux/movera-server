-- movera: no-transaction
-- Fable security C1 (2026-12-15, contract.json#cardPayments.refundDestinationCard): the card part of a refund is written
-- with destination card (back to the card; never a rider choice). Additive only (Rule 21, Rule 46): the CHECK is only
-- widened (the old values stay allowed), added NOT VALID and committed before its VALIDATE (light lock); dropped first,
-- so a start that stopped half-way runs the file again safely.
ALTER TABLE refunds DROP CONSTRAINT IF EXISTS refunds_destination_check;
ALTER TABLE refunds ADD CONSTRAINT refunds_destination_check CHECK (destination IN ('wallet', 'swish', 'bank', 'card')) NOT VALID;
ALTER TABLE refunds VALIDATE CONSTRAINT refunds_destination_check;

-- Undo only while no row has destination card.
-- undo:
-- ALTER TABLE refunds DROP CONSTRAINT IF EXISTS refunds_destination_check;
-- ALTER TABLE refunds ADD CONSTRAINT refunds_destination_check CHECK (destination IN ('wallet', 'swish', 'bank')) NOT VALID;
