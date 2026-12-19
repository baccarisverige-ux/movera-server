-- movera: no-transaction
-- v0.18.228 (DEBT-NEGATIVE-WALLET + DEBT-RETRY-DAILY, contract.json#debtWallet; P3 migration range 0198-0207). Additive
-- only (Rule 21, Rule 46): new nullable columns on rider_card_debts (no table rewrite), the status CHECK only widened
-- with 'disputed' (added NOT VALID, committed, then validated: light lock), and one new table for the tries of a card
-- debt. A no-transaction file, so each NOT VALID CHECK is committed before its VALIDATE; every statement is IF EXISTS /
-- IF NOT EXISTS or dropped first, so a start that stopped half-way runs the file again safely.

-- debtWallet.tries / hardStop / disputed: the last try, why the daily tries stopped, and who paused the debt.
ALTER TABLE rider_card_debts ADD COLUMN IF NOT EXISTS last_try_at timestamptz;
ALTER TABLE rider_card_debts ADD COLUMN IF NOT EXISTS stop_reason text;
ALTER TABLE rider_card_debts ADD COLUMN IF NOT EXISTS last_decline_code text;
ALTER TABLE rider_card_debts ADD COLUMN IF NOT EXISTS disputed_reason text;
ALTER TABLE rider_card_debts ADD COLUMN IF NOT EXISTS disputed_at timestamptz;
ALTER TABLE rider_card_debts ADD COLUMN IF NOT EXISTS disputed_by text;

-- debtWallet.statuses: + disputed (support paused it; no try of any kind). The old values stay allowed.
ALTER TABLE rider_card_debts DROP CONSTRAINT IF EXISTS rider_card_debts_status_check;
ALTER TABLE rider_card_debts ADD CONSTRAINT rider_card_debts_status_check CHECK (status IN ('open', 'next_payment', 'disputed', 'paid', 'waived')) NOT VALID;
ALTER TABLE rider_card_debts VALIDATE CONSTRAINT rider_card_debts_status_check;

-- debtWallet.tries: one row per counted try (daily, next ride, Pay now), n = the try number of that debt, op_key = its
-- outbox key (card_debt:<debtId>:<n>), so one try is one charge. off_session: the try ran without the rider (daily, next
-- ride); the networkGuard counts these per card over 30 days / 24 hours.
CREATE TABLE IF NOT EXISTS rider_card_debt_tries (
  debt_id           text NOT NULL REFERENCES rider_card_debts (debt_id),
  n                 integer NOT NULL CHECK (n >= 1),
  kind              text NOT NULL CHECK (kind IN ('daily', 'next_ride', 'pay_now')),
  payment_method_id text,
  off_session       boolean NOT NULL,
  result            text NOT NULL CHECK (result IN ('paid', 'declined', 'action_required')),
  decline_code      text,
  advice_code       text,
  op_key            text NOT NULL UNIQUE,
  at                timestamptz NOT NULL,
  PRIMARY KEY (debt_id, n)
);
CREATE INDEX IF NOT EXISTS rider_card_debt_tries_guard ON rider_card_debt_tries (debt_id, payment_method_id, at);

-- undo:
-- DROP TABLE IF EXISTS rider_card_debt_tries;
-- ALTER TABLE rider_card_debts DROP CONSTRAINT IF EXISTS rider_card_debts_status_check;
-- ALTER TABLE rider_card_debts ADD CONSTRAINT rider_card_debts_status_check CHECK (status IN ('open', 'next_payment', 'paid', 'waived')) NOT VALID;
-- ALTER TABLE rider_card_debts DROP COLUMN IF EXISTS disputed_by, DROP COLUMN IF EXISTS disputed_at, DROP COLUMN IF EXISTS disputed_reason,
--   DROP COLUMN IF EXISTS last_decline_code, DROP COLUMN IF EXISTS stop_reason, DROP COLUMN IF EXISTS last_try_at;
