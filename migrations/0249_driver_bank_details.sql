-- Contract v0.18.281 (contract.json#driverBankDetails.store, .key, .recentContactChange): the bank details a driver types in
-- the app. Only new tables; nothing else changes. The numbers and the holder's name are only in `ciphertext` (AES-256-GCM,
-- key_id names the server key); kind, country, last4 and bank_name are in the clear. The card job never reads them.

-- Every saved bank, newest = highest history_id.
CREATE TABLE IF NOT EXISTS driver_bank_details_history (
  history_id bigserial PRIMARY KEY,
  driver_id  text NOT NULL REFERENCES drivers (driver_id),
  kind       text NOT NULL CHECK (kind IN ('se', 'iban')),
  country    char(2) NOT NULL,
  last4      char(4) NOT NULL,
  bank_name  text,
  changed_at timestamptz NOT NULL,
  key_id     text NOT NULL,
  iv         bytea NOT NULL,
  tag        bytea NOT NULL,
  ciphertext bytea NOT NULL
);
CREATE INDEX IF NOT EXISTS driver_bank_details_history_driver ON driver_bank_details_history (driver_id, history_id DESC);

-- The bank that counts now: one row per driver, the same values as its history row.
CREATE TABLE IF NOT EXISTS driver_bank_details (
  driver_id  text PRIMARY KEY REFERENCES drivers (driver_id),
  history_id bigint NOT NULL REFERENCES driver_bank_details_history (history_id),
  kind       text NOT NULL CHECK (kind IN ('se', 'iban')),
  country    char(2) NOT NULL,
  last4      char(4) NOT NULL,
  bank_name  text,
  changed_at timestamptz NOT NULL,
  key_id     text NOT NULL,
  iv         bytea NOT NULL,
  tag        bytea NOT NULL,
  ciphertext bytea NOT NULL
);

-- A driver's phone or e-mail that was replaced, and when: a bank cannot be saved for 72 hours after it, and the old contact
-- is told of a refused save. Rows older than that are deleted by the card job.
CREATE TABLE IF NOT EXISTS driver_contact_changes (
  change_id  bigserial PRIMARY KEY,
  driver_id  text NOT NULL REFERENCES drivers (driver_id),
  what       text NOT NULL CHECK (what IN ('phone', 'email')),
  old_value  text NOT NULL,
  changed_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS driver_contact_changes_driver ON driver_contact_changes (driver_id, changed_at DESC);

-- undo: (only while no driver typed a bank; Rule 21: the banks would be lost, only with the owner's OK)
-- DROP TABLE IF EXISTS driver_contact_changes;
-- DROP TABLE IF EXISTS driver_bank_details;
-- DROP TABLE IF EXISTS driver_bank_details_history;
