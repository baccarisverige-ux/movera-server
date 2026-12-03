-- movera: no-transaction
-- v0.18.195 Face ID (Fable round 2 B1, round 3 S-B1): the sessions a biometric device opened, read when a reused token
-- ends them all (src/auth/biometric.ts). auth_sessions already exists, so Rule 46: built CONCURRENTLY, no table lock.
-- Safe to run again (IF NOT EXISTS). Runs after 0152_biometric_devices.sql (which adds the column).
CREATE INDEX CONCURRENTLY IF NOT EXISTS auth_sessions_biometric_device ON auth_sessions (biometric_device_row_id) WHERE biometric_device_row_id IS NOT NULL AND revoked_at IS NULL;
-- undo:
-- DROP INDEX CONCURRENTLY IF EXISTS auth_sessions_biometric_device;
