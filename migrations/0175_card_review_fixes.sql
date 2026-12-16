-- movera: no-transaction
-- v0.18.226 (Fable 2 payment review, 2026-12-14). Additive only (Rule 21, Rule 46): new nullable columns (no table
-- rewrite) and CHECKs added NOT VALID, then validated (light lock). Nothing is renamed or dropped except the debt status
-- CHECK, which is only widened (the old values stay allowed). Fable re-review (Rule 46): a no-transaction file, so each
-- NOT VALID CHECK is committed before its VALIDATE (the validate scan then takes only a light lock); every statement is
-- IF EXISTS / IF NOT EXISTS or dropped first, so a start that stopped half-way runs the file again safely. (Never applied
-- anywhere yet: main and the test server stop at 0170.)

-- N2: a held share's kept part is added up (never overwritten) and can never be below 0 or above the share itself.
ALTER TABLE card_transfer_items DROP CONSTRAINT IF EXISTS card_transfer_items_forfeit_range;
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

-- M5: SavedCard has expMonth / expYear (contract); read from Stripe when the card is saved (nullable: older rows are
-- filled from Stripe the first time they are listed).
ALTER TABLE rider_cards ADD COLUMN IF NOT EXISTS exp_month smallint;
ALTER TABLE rider_cards ADD COLUMN IF NOT EXISTS exp_year smallint;

-- M4: the ride's profile (personal | business). A business ride is paid by card / Apple Pay / Google Pay only, never
-- cash. Null = personal (every ride before this migration).
ALTER TABLE trips ADD COLUMN IF NOT EXISTS ride_profile text;
ALTER TABLE trips DROP CONSTRAINT IF EXISTS trips_ride_profile_check;
ALTER TABLE trips ADD CONSTRAINT trips_ride_profile_check CHECK (ride_profile IS NULL OR ride_profile IN ('personal', 'business')) NOT VALID;
ALTER TABLE trips VALIDATE CONSTRAINT trips_ride_profile_check;

-- undo:
-- ALTER TABLE trips DROP CONSTRAINT IF EXISTS trips_ride_profile_check;
-- ALTER TABLE trips DROP COLUMN IF EXISTS ride_profile;
-- ALTER TABLE rider_cards DROP COLUMN IF EXISTS exp_year;
-- ALTER TABLE rider_cards DROP COLUMN IF EXISTS exp_month;
-- ALTER TABLE card_alerts DROP COLUMN IF EXISTS solved_by;
-- ALTER TABLE card_ops DROP COLUMN IF EXISTS lease_until;
-- ALTER TABLE rider_card_debts DROP CONSTRAINT IF EXISTS rider_card_debts_status_check;
-- ALTER TABLE rider_card_debts ADD CONSTRAINT rider_card_debts_status_check CHECK (status IN ('open', 'next_payment', 'paid'));
-- ALTER TABLE card_transfer_items DROP CONSTRAINT IF EXISTS card_transfer_items_forfeit_range;
