-- P1 step 6 (Fable fix plan 6, owner Q2 2026-12-16; contract v0.18.226 cardPayments.walletAgreement): the rider's
-- agreement to later charges on Apple Pay / Google Pay (a new hold for a booked ride, a route change's extra hold, the
-- rest at the end, debt retry). One row per rider + wallet type + text version: accepted_at = the first time,
-- last_accepted_at = the latest wallet ride with that version. Kept when the rider is erased (language set to NULL).
-- Additive only (Rule 21, Rule 46): one new table; IF NOT EXISTS, so it runs again safely.
CREATE TABLE IF NOT EXISTS wallet_agreements (
  rider_id          text NOT NULL REFERENCES riders (rider_id),
  wallet_type       text NOT NULL CHECK (wallet_type IN ('apple_pay', 'google_pay')),
  text_version      integer NOT NULL CHECK (text_version >= 1),
  text_hash         char(64) NOT NULL,
  language          text,
  accepted_at       timestamptz NOT NULL,
  last_accepted_at  timestamptz NOT NULL,
  first_trip_id     text,
  PRIMARY KEY (rider_id, wallet_type, text_version)
);

-- undo:
-- DROP TABLE IF EXISTS wallet_agreements;
