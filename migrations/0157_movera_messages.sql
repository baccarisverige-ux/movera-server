-- v0.18.202 job 4 step 3 (contract.json#driverNoticeGroups.moveraSend; Fable 2026-12-05): Movera messages to drivers.
-- support_tickets.origin (person | movera; every older ticket person) and one row per bulk send (who, when, how many,
-- the cursor the batches move). Additive only (Rule 21). Rule 46: ADD COLUMN with a constant default rewrites no row;
-- the CHECK is added NOT VALID, then validated (light lock); the new table is new.
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'person';
ALTER TABLE support_tickets ADD CONSTRAINT support_tickets_origin_check CHECK (origin IN ('person', 'movera')) NOT VALID;
ALTER TABLE support_tickets VALIDATE CONSTRAINT support_tickets_origin_check;
CREATE TABLE IF NOT EXISTS movera_sends (
  send_id      text PRIMARY KEY,
  admin_id     text NOT NULL,
  all_drivers  boolean NOT NULL,
  driver_ids   text[],                -- the list (all_drivers false), sorted
  zone_ids     text[],                -- the admin's zones at the send; NULL = every zone (Super admin)
  title        text NOT NULL,
  body         text NOT NULL,
  queued       integer NOT NULL CHECK (queued >= 0),
  sent         integer NOT NULL DEFAULT 0,
  skipped      integer NOT NULL DEFAULT 0,
  cursor       text,                  -- the last driver id done (batches go in driver-id order)
  done         boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS movera_sends_created ON movera_sends (created_at DESC);
-- undo:
-- DROP TABLE IF EXISTS movera_sends;
-- ALTER TABLE support_tickets DROP CONSTRAINT IF EXISTS support_tickets_origin_check;
-- ALTER TABLE support_tickets DROP COLUMN IF EXISTS origin;
