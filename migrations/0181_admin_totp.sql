-- P1 step 3 (fix plan 13a, owner Q6 2026-12-16; contract v0.18.226 adminTwoFactor): admin two-step sign-in with an
-- authenticator app (TOTP, RFC 6238). The secret is stored only sealed (AES-256-GCM with the server key ADMIN_TOTP_KEY,
-- key_id names the key for a later rotation); recovery codes only as argon2 hashes. The switch "required" ships OFF.
-- Additive only (Rule 21, Rule 46): four new tables, nothing changes in an existing one (admins is untouched, so no
-- secret is ever read with an admin row); IF NOT EXISTS, so it runs again safely.

-- An enrolled admin: the sealed secret and the last 30 s step used (a code of that step or older is refused: no replay).
CREATE TABLE IF NOT EXISTS admin_totp (
  admin_id     text PRIMARY KEY REFERENCES admins (admin_id),
  secret_enc   bytea NOT NULL,             -- iv (12) | tag (16) | ciphertext
  key_id       text NOT NULL,
  enrolled_at  timestamptz NOT NULL,
  last_step    bigint NOT NULL DEFAULT 0
);

-- An enrol started and not yet confirmed (10 minutes).
CREATE TABLE IF NOT EXISTS admin_totp_pending (
  admin_id     text PRIMARY KEY REFERENCES admins (admin_id),
  secret_enc   bytea NOT NULL,
  key_id       text NOT NULL,
  created_at   timestamptz NOT NULL,
  expires_at   timestamptz NOT NULL
);

-- The 10 recovery codes of an enrol (argon2 hashes; shown once; each works once).
CREATE TABLE IF NOT EXISTS admin_totp_recovery_codes (
  code_id      bigserial PRIMARY KEY,
  admin_id     text NOT NULL REFERENCES admins (admin_id),
  code_hash    text NOT NULL,
  created_at   timestamptz NOT NULL,
  used_at      timestamptz
);
CREATE INDEX IF NOT EXISTS admin_totp_recovery_codes_admin ON admin_totp_recovery_codes (admin_id) WHERE used_at IS NULL;

-- The switch: every admin must use two-step sign-in (one row; OFF until a super admin turns it on).
CREATE TABLE IF NOT EXISTS admin_security_settings (
  id             smallint PRIMARY KEY CHECK (id = 1),
  totp_required  boolean NOT NULL DEFAULT false,
  updated_at     timestamptz NOT NULL,
  updated_by     text
);

-- undo:
-- DROP TABLE IF EXISTS admin_security_settings;
-- DROP TABLE IF EXISTS admin_totp_recovery_codes;
-- DROP TABLE IF EXISTS admin_totp_pending;
-- DROP TABLE IF EXISTS admin_totp;
