-- movera: no-transaction
-- v0.18.228 (contract.json#debtWallet.creditPaysDebt, owner W3 2026-12-16; P3 range 0198-0207): Movera credit pays a
-- card debt; the wallet ledger gets the kind card_debt_paid (−x, tripId = the debt's ride). Additive only (Rule 21,
-- Rule 46): the CHECK is only widened (every old kind stays allowed), swapped as ADD … NOT VALID + VALIDATE, each its own
-- statement in a no-transaction file. Re-runs safely (IF EXISTS).
ALTER TABLE wallet_entries DROP CONSTRAINT IF EXISTS wallet_entries_kind_check;
ALTER TABLE wallet_entries ADD CONSTRAINT wallet_entries_kind_check
  CHECK (kind IN ('topup', 'charge', 'refund', 'payout', 'adjustment', 'fee', 'debt_paid', 'card_debt_paid')) NOT VALID;
ALTER TABLE wallet_entries VALIDATE CONSTRAINT wallet_entries_kind_check;

-- undo: (only while no card_debt_paid row exists)
-- ALTER TABLE wallet_entries DROP CONSTRAINT IF EXISTS wallet_entries_kind_check;
-- ALTER TABLE wallet_entries ADD CONSTRAINT wallet_entries_kind_check CHECK (kind IN ('topup', 'charge', 'refund', 'payout', 'adjustment', 'fee', 'debt_paid')) NOT VALID;
