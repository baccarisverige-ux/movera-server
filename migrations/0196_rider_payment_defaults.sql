-- Payment screens D-1 (P2b foundations, Fable P2 ruling 2026-12-16): the rider's default payment method PER PROFILE.
-- One NEW table only (Rule 21, Rule 46: nothing existing changes, no lock on a live table). One row per rider and
-- profile (personal | business); method is a contract payment method; payment_method_id is the saved card (rider_cards)
-- for method 'card', else null. The old single default (POST /payment-methods/default) is not touched.
CREATE TABLE IF NOT EXISTS rider_payment_defaults (
  rider_id          text NOT NULL REFERENCES riders (rider_id),
  profile           text NOT NULL CHECK (profile IN ('personal', 'business')),
  method            text NOT NULL,
  payment_method_id text,
  updated_at        timestamptz NOT NULL,
  PRIMARY KEY (rider_id, profile)
);

-- undo:
-- DROP TABLE IF EXISTS rider_payment_defaults;
