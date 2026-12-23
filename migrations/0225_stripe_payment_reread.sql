-- L-FEE-WEBHOOK-ONLY (2026-12-22): a rider's fee or a driver's invoice paid by Stripe (stripe_payments) was recorded only by
-- Stripe's message (webhook). The card job now also reads such a payment again. Additive only: a column without a value
-- and a flag with a constant default (no table rewrite); no row is changed here.
-- last_read_at = when the job last asked Stripe; read_final = Stripe gave its last word, never asked again.
ALTER TABLE stripe_payments ADD COLUMN IF NOT EXISTS last_read_at timestamptz;
ALTER TABLE stripe_payments ADD COLUMN IF NOT EXISTS read_final boolean NOT NULL DEFAULT false;

-- undo:
-- ALTER TABLE stripe_payments DROP COLUMN IF EXISTS read_final;
-- ALTER TABLE stripe_payments DROP COLUMN IF EXISTS last_read_at;
