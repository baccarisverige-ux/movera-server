-- v0.18.206 (contract.json#categoryRulesAny.moreRules; owner 2026-12-09 "Yes must have rules of course"): the car facts
-- the per-category extra rules read (doors, body type, equipment) and the driver's pets opt-in. All nullable, no default:
-- NULL = not given (an older car breaks only a row that sets the matching field, and only while the country's
-- vehicles.moreRulesOn is true). No gender column (Fable condition 1).
-- Additive only (Rule 21): nullable columns without a default; no rewrite, no lock on a busy table (Rule 46).
ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS doors smallint;
ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS body_type text;
ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS features text[];
ALTER TABLE driver_phone_data ADD COLUMN IF NOT EXISTS pets_opt_in boolean;
-- undo:
-- ALTER TABLE driver_phone_data DROP COLUMN IF EXISTS pets_opt_in;
-- ALTER TABLE vehicles DROP COLUMN IF EXISTS features;
-- ALTER TABLE vehicles DROP COLUMN IF EXISTS body_type;
-- ALTER TABLE vehicles DROP COLUMN IF EXISTS doors;
