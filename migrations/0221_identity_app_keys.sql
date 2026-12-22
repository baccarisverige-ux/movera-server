-- "Verify your identity" (owner 2026-12-22, job 33): the iPhone keys Apple vouched for, one per installation of the driver
-- app, so a later scan can be checked against the same key. A public key and a counter only: nothing secret, no picture.
-- One new table, nothing else changes. IF NOT EXISTS, so the file runs again safely.
CREATE TABLE IF NOT EXISTS identity_app_keys (
  key_id     text PRIMARY KEY CHECK (length(key_id) <= 64),
  driver_id  text NOT NULL REFERENCES drivers (driver_id),
  public_key text NOT NULL,
  -- The highest counter seen: a signature with this number or a lower one was used before.
  counter    bigint NOT NULL DEFAULT 0 CHECK (counter >= 0),
  created_at timestamptz NOT NULL,
  used_at    timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS identity_app_keys_driver ON identity_app_keys (driver_id, created_at);

-- undo:
-- DROP TABLE IF EXISTS identity_app_keys;
