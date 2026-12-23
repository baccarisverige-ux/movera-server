-- movera: no-transaction
-- v0.18.259 (contract.json#cleaningClaims; owner decisions 185-188; MONEY; ships OFF: both zone switches default false).
-- A driver's cleaning fee claim after a finished ride, its photos (sealed like document files), and the earnings kind
-- cleaning_fee (the driver gets all of a paid claim, no commission). Additive only (Rule 21): two new tables, the kind
-- added to the CHECK (swapped as in 0162: ADD … NOT VALID + VALIDATE, each its own statement, Rule 46), one partial
-- unique index built CONCURRENTLY (at most one cleaning_fee entry per trip). Every statement re-runs safely.
CREATE TABLE IF NOT EXISTS cleaning_claims (
  claim_id              text PRIMARY KEY,
  trip_id               text NOT NULL UNIQUE REFERENCES trips (trip_id),
  driver_id             text NOT NULL,
  rider_id              text NOT NULL,
  zone_id               text NOT NULL,
  currency              text NOT NULL,
  state                 text NOT NULL CHECK (state IN ('asked', 'refused', 'approved', 'paid', 'disagreed', 'no_answer', 'upheld')),
  amount_asked_minor    bigint NOT NULL CHECK (amount_asked_minor >= 1),
  amount_approved_minor bigint CHECK (amount_approved_minor >= 1),
  words                 text NOT NULL,
  rider_words           text,
  admin_note            text,
  asked_at              timestamptz NOT NULL,
  decided_at            timestamptz,
  -- Set by support's first approve: from then on the customer sees the claim (never one refused straight from asked).
  first_approved_at     timestamptz,
  answer_by             timestamptz,
  paid_at               timestamptz,
  paid_intent_id        text
);
CREATE INDEX IF NOT EXISTS cleaning_claims_by_zone ON cleaning_claims (zone_id, asked_at DESC, claim_id DESC);
CREATE INDEX IF NOT EXISTS cleaning_claims_by_rider ON cleaning_claims (rider_id, asked_at DESC, claim_id DESC) WHERE first_approved_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS cleaning_claims_waiting ON cleaning_claims (answer_by) WHERE state = 'approved';

-- The photos, encrypted at rest with the documents key (documents/files.ts), 1-4 per claim, at most 10 MB each.
CREATE TABLE IF NOT EXISTS cleaning_claim_photos (
  photo_id   text PRIMARY KEY,
  claim_id   text NOT NULL REFERENCES cleaning_claims (claim_id),
  n          smallint NOT NULL CHECK (n BETWEEN 1 AND 4),
  media_type text NOT NULL CHECK (media_type IN ('image/jpeg', 'image/png', 'image/heic')),
  file_size  integer NOT NULL,
  key_id     text NOT NULL,
  iv         bytea NOT NULL,
  tag        bytea NOT NULL,
  ciphertext bytea NOT NULL,
  UNIQUE (claim_id, n)
);

ALTER TABLE earnings_entries DROP CONSTRAINT IF EXISTS earnings_entries_kind_check;
ALTER TABLE earnings_entries ADD CONSTRAINT earnings_entries_kind_check
  CHECK (kind IN ('trip', 'pickup_pay', 'fee_share', 'adjustment', 'tip', 'bonus', 'paid_to_movera', 'movera_credit', 'cleaning_fee')) NOT VALID;
ALTER TABLE earnings_entries VALIDATE CONSTRAINT earnings_entries_kind_check;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS earnings_cleaning_fee_once ON earnings_entries (trip_id) WHERE kind = 'cleaning_fee';

-- undo: (only while no cleaning_fee entry exists; Rule 21: the claims would be lost, only with the owner's OK)
-- DROP INDEX CONCURRENTLY IF EXISTS earnings_cleaning_fee_once;
-- ALTER TABLE earnings_entries DROP CONSTRAINT IF EXISTS earnings_entries_kind_check;
-- ALTER TABLE earnings_entries ADD CONSTRAINT earnings_entries_kind_check CHECK (kind IN ('trip', 'pickup_pay', 'fee_share', 'adjustment', 'tip', 'bonus', 'paid_to_movera', 'movera_credit')) NOT VALID;
-- DROP TABLE IF EXISTS cleaning_claim_photos;
-- DROP TABLE IF EXISTS cleaning_claims;
