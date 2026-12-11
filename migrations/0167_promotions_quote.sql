-- v0.18.213 draft (contract.json#promotions.quote; Lane B job 2 step b2, the wiring): the discount a quote was given.
-- ONE new nullable column (Rule 21, Rule 46: nothing existing is changed or rewritten; ADD COLUMN without a default takes
-- no table rewrite). NULL = no discount (every quote today, and every quote while CountryRules.promotions.enabled is off).
-- The value is the engine's answer { source, id, amountMinor, percentOff, capMinor, paidBy }: the price lock a booking holds.
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS applied_discount jsonb;

-- Undo (run by hand only; drops the stored discounts of open quotes, never money records):
-- ALTER TABLE quotes DROP COLUMN IF EXISTS applied_discount;
