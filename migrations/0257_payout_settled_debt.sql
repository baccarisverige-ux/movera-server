-- contract.json#debtModel.driverOwes.netting (0.18.343; owner 2026-12-29 "Yes, add them"): the part of a payout above 0
-- that was settled against what the driver owed Movera when it was paid by hand (Payout.settledAgainstDebt). Additive,
-- nullable, no default, no rewrite of the table; NULL = nothing settled (every payout before this step). Safe to run twice.
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS settled_debt_minor bigint;
-- undo:
-- ALTER TABLE payouts DROP COLUMN IF EXISTS settled_debt_minor;
