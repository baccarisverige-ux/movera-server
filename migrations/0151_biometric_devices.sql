-- v0.18.195 (job 0.18.189, renumbered 2026-12-02 from 0148; contract.json#biometricSignIn; owner 2026-11-29 "Build now", "SMS only the first time to sign in"; Rules
-- plan/PLAN-biometric-signin.md): one row per phone on which a rider or driver turned biometric sign-in on. Only the
-- SHA-256 of the random token is kept (never the token, never anything biometric). Additive only (Rule 21): a new table.
CREATE TABLE IF NOT EXISTS biometric_devices (
  id text PRIMARY KEY,                          -- bio_ + ULID
  actor text NOT NULL CHECK (actor IN ('rider', 'driver')),
  subject_id text NOT NULL,                     -- rider_id / driver_id
  device_id text NOT NULL,                      -- a random id the app made once for this install
  platform text NOT NULL CHECK (platform IN ('ios', 'android')),
  kind text NOT NULL CHECK (kind IN ('face', 'fingerprint', 'iris', 'unknown')),
  token_sha256 text NOT NULL,                   -- the current single-use token
  prev_token_sha256 text,                       -- the one before, accepted again only as a lost answer (60 s)
  rotated_at timestamptz,
  prev_token_used boolean NOT NULL DEFAULT false, -- the previous token was already replayed once as a lost answer
  session_id text,                              -- the last session this device opened (its end other than by expiry ends the device)
  last_sms_at timestamptz NOT NULL,             -- the SMS sign-in that started the chain on this phone (maxAgeDays)
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  revoked_reason text
);
CREATE UNIQUE INDEX IF NOT EXISTS biometric_devices_token ON biometric_devices (token_sha256);
CREATE INDEX IF NOT EXISTS biometric_devices_prev_token ON biometric_devices (prev_token_sha256) WHERE prev_token_sha256 IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS biometric_devices_active ON biometric_devices (actor, subject_id, device_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS biometric_devices_session ON biometric_devices (session_id) WHERE revoked_at IS NULL;
-- undo: (Rule 21: only with the owner's OK; every phone would need an SMS sign-in again)
-- DROP TABLE IF EXISTS biometric_devices;
