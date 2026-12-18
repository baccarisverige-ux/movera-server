-- movera: no-transaction
-- P1 step 2d (Fable, owner rule "everything found gets done"; contract auth accountChange "Wrong tries carry over a
-- restart (5 per hour, auth.otp)"): a code of the account PHONE change is tied to the account that asked for it, so the
-- server counts that account's wrong codes over the hour across new codes (as the e-mail change does) and refuses a new
-- start (no SMS sent) while they are at 5. Sign-in codes keep change_subject NULL and are not affected.
-- Additive only (Rule 21, Rule 46): one nullable column, no default, no rewrite; the index is built CONCURRENTLY and
-- only over the change codes. IF NOT EXISTS, so it runs again safely.
ALTER TABLE otp_sessions ADD COLUMN IF NOT EXISTS change_subject text;   -- '<actor>:<subject id>' of an account phone change
CREATE INDEX CONCURRENTLY IF NOT EXISTS otp_sessions_change_subject ON otp_sessions (change_subject, created_at) WHERE change_subject IS NOT NULL;

-- undo:
-- DROP INDEX CONCURRENTLY IF EXISTS otp_sessions_change_subject;
-- ALTER TABLE otp_sessions DROP COLUMN IF EXISTS change_subject;
