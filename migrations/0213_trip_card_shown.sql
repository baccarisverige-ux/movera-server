-- movera: no-transaction
-- P1 step 8(b) (Fable P1 B1-B8; card-ON blocker CARD-ON-LIST 6.0): the card behind a ride, stored on the trip when its
-- hold is recorded (also for Apple Pay / Google Pay, whose card is not a saved card): the brand in lower case as Stripe
-- gives it (max 32 characters, B7) and the last 4 digits (never dynamic_last4). NULL on older trips and on rides with
-- no hold (they fall back as before). Never sent to the driver (B5); emptied when the rider's card data is erased (B6).
-- Additive only (Rule 21, Rule 46): two nullable columns (no table rewrite) and CHECKs added NOT VALID, committed
-- before their VALIDATE (light lock); dropped first, so a start that stopped half-way runs the file again safely.
ALTER TABLE trips ADD COLUMN IF NOT EXISTS payment_card_brand text;
ALTER TABLE trips ADD COLUMN IF NOT EXISTS payment_card_last4 text;
ALTER TABLE trips DROP CONSTRAINT IF EXISTS trips_payment_card_last4_check;
ALTER TABLE trips ADD CONSTRAINT trips_payment_card_last4_check CHECK (payment_card_last4 ~ '^[0-9]{4}$') NOT VALID;
ALTER TABLE trips VALIDATE CONSTRAINT trips_payment_card_last4_check;
ALTER TABLE trips DROP CONSTRAINT IF EXISTS trips_payment_card_brand_check;
ALTER TABLE trips ADD CONSTRAINT trips_payment_card_brand_check CHECK (char_length(payment_card_brand) <= 32) NOT VALID;
ALTER TABLE trips VALIDATE CONSTRAINT trips_payment_card_brand_check;

-- undo:
-- ALTER TABLE trips DROP CONSTRAINT IF EXISTS trips_payment_card_brand_check;
-- ALTER TABLE trips DROP CONSTRAINT IF EXISTS trips_payment_card_last4_check;
-- ALTER TABLE trips DROP COLUMN IF EXISTS payment_card_last4;
-- ALTER TABLE trips DROP COLUMN IF EXISTS payment_card_brand;
