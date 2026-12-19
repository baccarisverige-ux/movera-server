-- v0.18.226 (contract.json#documentNumbers, P1d, owner 2026-12-16): the licence number of a company (SE
-- taxitrafiktillstånd, FR REVTC registration number). The admin types it when he approves the licence document
-- (taxi_traffic_permit / vtc_register_certificate); it is stored on the fleet, normalised (trim, one space, upper case),
-- and printed later on rider invoices. Every change is kept in fleet_licence_number_history (the typed number, who,
-- when, why, which document). Additive only (Rule 21, Rule 46): three nullable columns, one new table; no rewrite of
-- fleets; IF NOT EXISTS, so the file runs again safely. NULL = no number typed yet (every fleet before this release).
ALTER TABLE fleets ADD COLUMN IF NOT EXISTS licence_number text;
ALTER TABLE fleets ADD COLUMN IF NOT EXISTS licence_number_updated_at timestamptz;
ALTER TABLE fleets ADD COLUMN IF NOT EXISTS licence_number_updated_by text;

CREATE TABLE IF NOT EXISTS fleet_licence_number_history (
  history_id   bigserial PRIMARY KEY,
  fleet_id     text NOT NULL REFERENCES fleets (fleet_id),
  licence_number text,
  source       text NOT NULL CHECK (source IN ('document_review', 'admin_edit')),
  document_id  text,
  reason       text,
  set_by       text NOT NULL,
  set_at       timestamptz NOT NULL,
  erased       boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS fleet_licence_number_history_fleet ON fleet_licence_number_history (fleet_id, set_at);

-- undo:
-- DROP TABLE IF EXISTS fleet_licence_number_history;
-- ALTER TABLE fleets DROP COLUMN IF EXISTS licence_number_updated_by;
-- ALTER TABLE fleets DROP COLUMN IF EXISTS licence_number_updated_at;
-- ALTER TABLE fleets DROP COLUMN IF EXISTS licence_number;
