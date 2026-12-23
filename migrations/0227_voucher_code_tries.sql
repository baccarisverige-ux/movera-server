-- L-VOUCHER-WRONG-CODES (leading session 2026-12-23, questions 26 and 29): every wrong voucher code a rider sends is one
-- row, written outside the redeem transaction (a wrong code rolls that back). 5 rows in 15 minutes stop the tries for 15
-- minutes (promotions/voucherTries.ts). A new table only: nothing else is read or changed. Rows older than a day are
-- removed by the housekeeping job (cleanup_voucher_code_tries).
CREATE TABLE IF NOT EXISTS voucher_code_tries (
  try_id   bigserial PRIMARY KEY,
  rider_id text NOT NULL,
  at       timestamptz NOT NULL,
  -- L-VOUCHER-TRIES-RACE: 'pending' = a redeem in flight, reserved under a per-rider lock before the code is read (it
  -- counts, so codes sent at the same moment cannot all pass); 'wrong' = answered voucher_invalid. A right code's row
  -- is removed; a pending row older than 2 minutes no longer counts.
  state    text NOT NULL DEFAULT 'wrong' CHECK (state IN ('pending', 'wrong'))
);
CREATE INDEX IF NOT EXISTS voucher_code_tries_rider ON voucher_code_tries (rider_id, at DESC);

-- undo:
-- DROP TABLE IF EXISTS voucher_code_tries;
