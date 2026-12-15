-- movera: no-transaction
-- Fable security H1 (2026-12-15, contract.json#cardPayments.transferRefused): a driver transfer Stripe refused (HTTP 400)
-- is not final. card_ops.refusals counts the refusals of an op; the next try sends the Stripe idempotency key
-- <op_key>:r<refusals> (Stripe keeps a refusal on its key). Additive only (Rule 21, Rule 46): one nullable column, no
-- table rewrite, no lock beyond the catalogue; IF NOT EXISTS, so it runs again safely. Null = never refused.
ALTER TABLE card_ops ADD COLUMN IF NOT EXISTS refusals smallint;

-- undo:
-- ALTER TABLE card_ops DROP COLUMN IF EXISTS refusals;
