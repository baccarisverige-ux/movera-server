-- P1 step 4 (fix plan 13b, owner Q5 2026-12-16 + P1 4a / START ON; contract v0.18.226 adminApproval): a second admin
-- approves admin refunds above a per-currency maximum (2 000 kr SEK, 180 EUR); a single admin approves his own with a
-- fresh two-step code. The switch and the maximums are a super admin setting (no row = the contract's defaults, ON).
-- Additive only (Rule 21, Rule 46): one new table and two nullable columns on approvals (no default, no rewrite);
-- IF NOT EXISTS, so it runs again safely.
CREATE TABLE IF NOT EXISTS admin_approval_settings (
  id          smallint PRIMARY KEY CHECK (id = 1),
  on_switch   boolean NOT NULL,
  max_minor   jsonb NOT NULL,                 -- {"SEK": 200000, "EUR": 18000}; a currency missing = every amount held
  updated_at  timestamptz NOT NULL,
  updated_by  text
);
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS amount_minor bigint;   -- the money asked for (for the list), minor units
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS currency text;

-- undo:
-- ALTER TABLE approvals DROP COLUMN IF EXISTS currency;
-- ALTER TABLE approvals DROP COLUMN IF EXISTS amount_minor;
-- DROP TABLE IF EXISTS admin_approval_settings;
