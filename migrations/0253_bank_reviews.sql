-- Contract v0.18.332 (contract.json#driverBankDetails.review): the bank statement and the typed details are approved or
-- rejected together. Additive; nothing that is stored changes and no bank becomes approved by this step.

-- Which typed bank a decision is about: new at every changed save (numbers or holder name).
ALTER TABLE driver_bank_details ADD COLUMN IF NOT EXISTS bank_id text;
-- When these details were saved (also for a new holder name alone, which leaves changed_at as it is).
ALTER TABLE driver_bank_details ADD COLUMN IF NOT EXISTS saved_at timestamptz;
UPDATE driver_bank_details SET bank_id = 'bnk_' || history_id, saved_at = changed_at WHERE bank_id IS NULL;

-- One row per decision. It counts only while ended_at is null and the bank and the statement's file are still the same;
-- a changed bank, a new file or a rejected statement ends it.
CREATE TABLE IF NOT EXISTS driver_bank_reviews (
  review_id   bigserial PRIMARY KEY,
  driver_id   text NOT NULL REFERENCES drivers (driver_id),
  bank_id     text NOT NULL,
  document_id text NOT NULL,
  file_at     timestamptz NOT NULL,
  decision    text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  note        text,
  decided_by  text NOT NULL,
  decided_at  timestamptz NOT NULL,
  ended_at    timestamptz
);
-- At most one decision counts per driver; also the lookup of every state (one driver, a payout, the list of banks).
CREATE UNIQUE INDEX IF NOT EXISTS driver_bank_reviews_current ON driver_bank_reviews (driver_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS driver_bank_reviews_driver ON driver_bank_reviews (driver_id, review_id DESC);

-- undo: (only while no bank was decided; Rule 21: the decisions would be lost, only with the owner's OK)
-- DROP TABLE IF EXISTS driver_bank_reviews;
-- ALTER TABLE driver_bank_details DROP COLUMN IF EXISTS bank_id;
-- ALTER TABLE driver_bank_details DROP COLUMN IF EXISTS saved_at;
