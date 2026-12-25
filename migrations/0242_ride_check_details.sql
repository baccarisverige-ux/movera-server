-- movera-server migration 0242: ride check: the reason, the follow-up answers and the person's own words
-- (contract v0.18.285, contract.json#safety.rideCheck.details). Three empty columns: no rewrite, no long lock.
-- note is private free text; it is emptied when the person's account is erased (src/accounts/deletion.ts).
ALTER TABLE ride_checks ADD COLUMN IF NOT EXISTS reason_code text;
ALTER TABLE ride_checks ADD COLUMN IF NOT EXISTS details jsonb;
ALTER TABLE ride_checks ADD COLUMN IF NOT EXISTS note text;

-- undo: (Rule 21: the answers would be lost, only with the owner's OK)
-- ALTER TABLE ride_checks DROP COLUMN IF EXISTS note;
-- ALTER TABLE ride_checks DROP COLUMN IF EXISTS details;
-- ALTER TABLE ride_checks DROP COLUMN IF EXISTS reason_code;
