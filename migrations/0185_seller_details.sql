-- SELLER-DETAILS (fix-plan step 10; owner 2026-12-16: the seller of a ride is the driver's fleet (company); contract
-- v0.18.226, contract.json#sellerDetails). Additive only. Number 0185 is P1b's (P1 0178-0184).

-- A fleet's VAT number (canonical form, sellerDetails.normalise; NULL = none) and its VAT answer: true = VAT registered,
-- false = said "not VAT registered", NULL = not answered yet (never read as false).
ALTER TABLE fleets ADD COLUMN IF NOT EXISTS vat_number text;
ALTER TABLE fleets ADD COLUMN IF NOT EXISTS vat_registered boolean;
-- The day the current VAT answer is valid from (sellerDetails.vatFrom); NULL while unanswered.
ALTER TABLE fleets ADD COLUMN IF NOT EXISTS vat_registered_from date;

-- Every saved change of a fleet's address, VAT answer or VAT number, with the full old and new values
-- (contract.json#sellerDetails.history; read only with drivers.viewSensitive). before / after are
-- { address, vatRegistered, vatRegisteredFrom, vatNumber } JSON (the VAT status periods). subject_type leaves room for
-- other sellers later. erased = the owner of a one-person fleet was erased: address and vatNumber blanked (sellerDetails.erase).
CREATE TABLE IF NOT EXISTS seller_details_history (
  change_id    text PRIMARY KEY,
  subject_type text NOT NULL CHECK (subject_type IN ('fleet')),
  subject_id   text NOT NULL,
  changed_by   text NOT NULL CHECK (changed_by IN ('driver', 'admin')),
  admin_id     text,
  reason       text,
  before       jsonb NOT NULL,
  after        jsonb NOT NULL,
  erased       boolean NOT NULL DEFAULT false,
  at           timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS seller_details_history_subject ON seller_details_history (subject_type, subject_id, at DESC);

-- undo:
-- DROP TABLE IF EXISTS seller_details_history;
-- ALTER TABLE fleets DROP COLUMN IF EXISTS vat_registered_from;
-- ALTER TABLE fleets DROP COLUMN IF EXISTS vat_registered;
-- ALTER TABLE fleets DROP COLUMN IF EXISTS vat_number;
