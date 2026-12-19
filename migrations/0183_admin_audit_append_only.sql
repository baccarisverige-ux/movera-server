-- P1 step 4 (fix plan 13b; contract v0.18.226 adminApproval.audit): admin_audit was "append-only" by comment only. Now
-- the database refuses UPDATE, DELETE and TRUNCATE on it, whoever asks (the server never changes an audit row; account
-- erase and the retention jobs do not touch it). Undoing it needs the database owner (the undo below), never the app.
-- Additive only (Rule 46): a function and two triggers; CREATE OR REPLACE / DROP IF EXISTS, so it runs again safely.
CREATE OR REPLACE FUNCTION admin_audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'admin_audit is append-only (% refused)', TG_OP USING ERRCODE = 'insufficient_privilege';
END;
$$;
DROP TRIGGER IF EXISTS admin_audit_no_change ON admin_audit;
CREATE TRIGGER admin_audit_no_change BEFORE UPDATE OR DELETE ON admin_audit FOR EACH ROW EXECUTE FUNCTION admin_audit_append_only();
DROP TRIGGER IF EXISTS admin_audit_no_truncate ON admin_audit;
CREATE TRIGGER admin_audit_no_truncate BEFORE TRUNCATE ON admin_audit FOR EACH STATEMENT EXECUTE FUNCTION admin_audit_append_only();

-- undo:
-- DROP TRIGGER IF EXISTS admin_audit_no_truncate ON admin_audit;
-- DROP TRIGGER IF EXISTS admin_audit_no_change ON admin_audit;
-- DROP FUNCTION IF EXISTS admin_audit_append_only();
