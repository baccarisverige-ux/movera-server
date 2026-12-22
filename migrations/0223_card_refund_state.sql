-- Plan job 13 (2026-12-22, contract.json RiderRefund.cardRefund, 0.18.245): the app is told what really happened to a card
-- refund, and a refund Stripe could not give back becomes the rider's to choose. Additive only: two columns, no rewrite.
--   card_tracked: this refund's Stripe refunds name it (card_ops payload refundId). false = made before this: not known.
--   split_of: the part of another refund the card could not take. It is the same money (the first row got smaller), so it
--   gets no credit note of its own.
ALTER TABLE refunds ADD COLUMN IF NOT EXISTS card_tracked boolean NOT NULL DEFAULT false;
ALTER TABLE refunds ADD COLUMN IF NOT EXISTS split_of text;

-- undo:
-- ALTER TABLE refunds DROP COLUMN IF EXISTS split_of;
-- ALTER TABLE refunds DROP COLUMN IF EXISTS card_tracked;
