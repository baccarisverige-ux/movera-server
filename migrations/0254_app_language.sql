-- Texts follow the language the app shows (contract.json#noticeLanguage.appLanguage, owner 2026-12-26).
-- app_language: sv, fr or en as the app last reported it; null = never reported, the rule of before.
-- card_consent_shown: the consent texts of the rider's last card setups, newest first, [{ id, text }].
-- wallet_agreement_shown: the language the wallet agreement was last read in.
-- Four empty columns: no default, no rewrite. Safe to run twice. Emptied when the account is erased (src/accounts/deletion.ts).
ALTER TABLE riders ADD COLUMN IF NOT EXISTS app_language text;
ALTER TABLE riders ADD COLUMN IF NOT EXISTS card_consent_shown jsonb;
ALTER TABLE riders ADD COLUMN IF NOT EXISTS wallet_agreement_shown text;
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS app_language text;

-- undo:
-- ALTER TABLE drivers DROP COLUMN IF EXISTS app_language;
-- ALTER TABLE riders DROP COLUMN IF EXISTS wallet_agreement_shown;
-- ALTER TABLE riders DROP COLUMN IF EXISTS card_consent_shown;
-- ALTER TABLE riders DROP COLUMN IF EXISTS app_language;
