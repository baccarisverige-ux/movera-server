-- movera: no-transaction
-- R4 / R5 (owner 2026-12-24, plan/reports/server-routes/PROOF-ORDER.md R4 R5): Approve of a driver's paper counts only for
-- the file version the admin opened. The review reads that admin's last opening of the document from the audit
-- (action document.file); this index keeps that one-row read fast however long the audit grows.
CREATE INDEX CONCURRENTLY IF NOT EXISTS admin_audit_document_file_idx ON admin_audit (target_id, admin_id, at DESC, audit_id DESC) WHERE action = 'document.file';

-- undo:
-- DROP INDEX CONCURRENTLY IF EXISTS admin_audit_document_file_idx;
