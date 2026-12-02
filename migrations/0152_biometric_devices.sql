-- v0.18.195 (job 0.18.189, renumbered 2026-12-02 from 0148, then 0151 -> 0152 after the route job's 0151; contract.json#biometricSignIn; owner 2026-11-29 "Build now", "SMS only the first time to sign in"; Rules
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
  rotated_at timestamptz,                       -- the last rotation
  session_id text,                              -- the last session this device opened (its end other than by expiry ends the device)
  last_sms_at timestamptz NOT NULL,             -- the SMS sign-in that started the chain on this phone (maxAgeDays)
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  revoked_reason text
);
CREATE UNIQUE INDEX IF NOT EXISTS biometric_devices_token ON biometric_devices (token_sha256);
CREATE UNIQUE INDEX IF NOT EXISTS biometric_devices_active ON biometric_devices (actor, subject_id, device_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS biometric_devices_session ON biometric_devices (session_id) WHERE revoked_at IS NULL;
-- v0.18.195 (owner 2026-12-02, contract.json#biometricSignIn.status / invitePush): what each phone reported (biometrics
-- enrolled, "Använd inte Face ID" chosen) and when the one-time Face ID push went to the person. No place, nothing biometric.
CREATE TABLE IF NOT EXISTS biometric_status (
  actor text NOT NULL CHECK (actor IN ('rider', 'driver')),
  subject_id text NOT NULL,
  device_id text NOT NULL,
  platform text NOT NULL CHECK (platform IN ('ios', 'android')),
  capable boolean NOT NULL,
  declined boolean NOT NULL,
  reported_at timestamptz NOT NULL,
  invite_sent_at timestamptz,
  PRIMARY KEY (actor, subject_id, device_id)
);
CREATE INDEX IF NOT EXISTS biometric_status_invite ON biometric_status (actor, subject_id) WHERE invite_sent_at IS NULL;
-- Fable review 2026-12-02 (S2, contract.json#biometricSignIn.lostAnswer): every superseded token's hash. Presenting one
-- again is reuse: the device and its sessions end (biometric_token_reused).
CREATE TABLE IF NOT EXISTS biometric_token_history (
  token_sha256 text PRIMARY KEY,
  device_row_id text NOT NULL,                  -- biometric_devices.id
  superseded_at timestamptz NOT NULL
);
-- Fable review 2026-12-02 (S6): how a session was opened (sms, provider, biometric; null = before this column).
ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS opened_by text;
-- Fable round 2 (B1): the biometric device (biometric_devices.id) that opened the session; a reused token ends them all.
ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS biometric_device_row_id text;
CREATE INDEX IF NOT EXISTS auth_sessions_biometric_device ON auth_sessions (biometric_device_row_id) WHERE biometric_device_row_id IS NOT NULL AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS biometric_token_history_age ON biometric_token_history (superseded_at);
-- undo: (Rule 21: only with the owner's OK; every phone would need an SMS sign-in again)
-- ALTER TABLE auth_sessions DROP COLUMN IF EXISTS biometric_device_row_id; ALTER TABLE auth_sessions DROP COLUMN IF EXISTS opened_by; DROP TABLE IF EXISTS biometric_token_history; DROP TABLE IF EXISTS biometric_status; DROP TABLE IF EXISTS biometric_devices;
