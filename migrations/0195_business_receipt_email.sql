-- Payment screens D-5 (owner 2026-12-15, pictures 9a–9g): a Business rider's work e-mail for ride receipts.
-- Two NEW tables only (Rule 21, Rule 46: nothing existing changes, no lock on a live table).
-- rider_business_receipt_emails: the one VERIFIED work address per rider; it stays until a new one is verified.
-- rider_business_receipt_email_challenges: each code sent (hashed code, never the code itself); email_sha256 is the
-- lower-cased address hashed, so the per-address limits count without searching the address in clear.
CREATE TABLE IF NOT EXISTS rider_business_receipt_emails (
  rider_id    text PRIMARY KEY REFERENCES riders (rider_id),
  email       text NOT NULL,
  verified_at timestamptz NOT NULL,
  updated_at  timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS rider_business_receipt_email_challenges (
  challenge_id text PRIMARY KEY,
  rider_id     text NOT NULL REFERENCES riders (rider_id),
  email        text NOT NULL,
  email_sha256 text NOT NULL,
  code_sha256  text NOT NULL,
  attempts     smallint NOT NULL DEFAULT 0,
  delivery     text NOT NULL CHECK (delivery IN ('sending', 'sent', 'pending_provider')),
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS rider_business_receipt_email_challenges_rider_idx ON rider_business_receipt_email_challenges (rider_id, created_at);
CREATE INDEX IF NOT EXISTS rider_business_receipt_email_challenges_address_idx ON rider_business_receipt_email_challenges (email_sha256, created_at);

-- undo:
-- DROP TABLE IF EXISTS rider_business_receipt_email_challenges;
-- DROP TABLE IF EXISTS rider_business_receipt_emails;
