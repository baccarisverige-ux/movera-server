-- movera: no-transaction
-- v0.18.230 L-ERASED-DEBT-WRITEOFF (contract.json#debtWallet.erasedRider; owner answer A, owner 2026-12-19 "14 days
-- (Recommended)" and "Build now (Recommended)"): the card job writes off a card debt of an ERASED rider (status
-- written_off, by 'system:erased_rider'), so her Stripe customer and saved cards can be deleted. Additive only (Rule 21,
-- Rule 46): two nullable columns on rider_card_debts (no table rewrite) and the status CHECK only widened with
-- 'written_off' (added NOT VALID, committed, then validated: light lock). A no-transaction file; every statement is
-- IF NOT EXISTS or dropped first, so a start that stopped half-way runs the file again safely. Nothing removed or renamed.
ALTER TABLE rider_card_debts ADD COLUMN IF NOT EXISTS written_off_at timestamptz;
ALTER TABLE rider_card_debts ADD COLUMN IF NOT EXISTS written_off_by text;

-- debtWallet.statuses: + written_off (added at the end). The old values stay allowed.
ALTER TABLE rider_card_debts DROP CONSTRAINT IF EXISTS rider_card_debts_status_check;
ALTER TABLE rider_card_debts ADD CONSTRAINT rider_card_debts_status_check CHECK (status IN ('open', 'next_payment', 'disputed', 'paid', 'waived', 'written_off')) NOT VALID;
ALTER TABLE rider_card_debts VALIDATE CONSTRAINT rider_card_debts_status_check;

-- undo: (nothing to undo in data; only while no row uses written_off)
-- ALTER TABLE rider_card_debts DROP CONSTRAINT IF EXISTS rider_card_debts_status_check;
-- ALTER TABLE rider_card_debts ADD CONSTRAINT rider_card_debts_status_check CHECK (status IN ('open', 'next_payment', 'disputed', 'paid', 'waived')) NOT VALID;
-- ALTER TABLE rider_card_debts VALIDATE CONSTRAINT rider_card_debts_status_check;
-- ALTER TABLE rider_card_debts DROP COLUMN IF EXISTS written_off_by;
-- ALTER TABLE rider_card_debts DROP COLUMN IF EXISTS written_off_at;
