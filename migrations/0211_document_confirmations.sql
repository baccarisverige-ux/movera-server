-- v0.18.226 (contract.json#documentNumbers, P1d, owner 2026-12-16): the admin's "matches the document" tick. When he
-- approves a company_registration (org number) or a vehicle_registration (plate) he confirms the value the company typed;
-- the exact value he saw is kept, so a later change of the org number or the plate shows "not confirmed" again. One
-- row per document and field; it goes with its document (ON DELETE CASCADE). Additive only (Rule 21, Rule 46): one new
-- table; IF NOT EXISTS, so the file runs again safely.
CREATE TABLE IF NOT EXISTS document_confirmations (
  document_id     text NOT NULL REFERENCES documents (document_id) ON DELETE CASCADE,
  field           text NOT NULL CHECK (field IN ('org_number', 'plate')),
  value_confirmed text NOT NULL,
  confirmed_by    text NOT NULL,
  confirmed_at    timestamptz NOT NULL,
  PRIMARY KEY (document_id, field)
);

-- undo:
-- DROP TABLE IF EXISTS document_confirmations;
