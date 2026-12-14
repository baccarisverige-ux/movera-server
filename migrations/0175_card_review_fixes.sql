-- v0.18.226 (Fable 2 payment review, 2026-12-14). Additive only (Rule 21, Rule 46): new nullable columns (no table
-- rewrite) and CHECKs added NOT VALID, then validated (light lock). Nothing is renamed or dropped except the debt status
-- CHECK, which is only widened (the old values stay allowed).

-- N2: a held share's kept part is added up (never overwritten) and can never be below 0 or above the share itself.
ALTER TABLE card_transfer_items ADD CONSTRAINT card_transfer_items_forfeit_range CHECK (forfeited_minor >= 0 AND forfeited_minor <= amount_minor) NOT VALID;
ALTER TABLE card_transfer_items VALIDATE CONSTRAINT card_transfer_items_forfeit_range;

-- M1: a refund stops the card debt of its trip (waived: never charged again).
ALTER TABLE rider_card_debts DROP CONSTRAINT IF EXISTS rider_card_debts_status_check;
ALTER TABLE rider_card_debts ADD CONSTRAINT rider_card_debts_status_check CHECK (status IN ('open', 'next_payment', 'paid', 'waived')) NOT VALID;
ALTER TABLE rider_card_debts VALIDATE CONSTRAINT rider_card_debts_status_check;

-- SHOULD (stuck claims): a claim on a card_ops row is a lease; a run that died leaves it to the next run after lease_until.
ALTER TABLE card_ops ADD COLUMN IF NOT EXISTS lease_until timestamptz;

-- M8: who closed a card alert in the admin panel (solved_at already exists).
ALTER TABLE card_alerts ADD COLUMN IF NOT EXISTS solved_by text;

-- undo:
-- ALTER TABLE card_alerts DROP COLUMN IF EXISTS solved_by;
-- ALTER TABLE card_ops DROP COLUMN IF EXISTS lease_until;
-- ALTER TABLE rider_card_debts DROP CONSTRAINT IF EXISTS rider_card_debts_status_check;
-- ALTER TABLE rider_card_debts ADD CONSTRAINT rider_card_debts_status_check CHECK (status IN ('open', 'next_payment', 'paid'));
-- ALTER TABLE card_transfer_items DROP CONSTRAINT IF EXISTS card_transfer_items_forfeit_range;
