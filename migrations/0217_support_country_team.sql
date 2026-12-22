-- Contract v0.18.231 (contract.json#alertDesk.noZoneTickets, adminLiveEvents.noZoneTickets): the alert and the live event
-- of a ticket WITHOUT a zone belong to the team of its country. Additive only (Rule 21, Rule 46): two nullable columns
-- and one trigger function that also writes the country; the running server ignores it.
ALTER TABLE admin_live_events ADD COLUMN IF NOT EXISTS country text;
ALTER TABLE admin_alert_records ADD COLUMN IF NOT EXISTS country text;

CREATE OR REPLACE FUNCTION admin_live_publish(p_type text, p_entity text, p_zone text, p_country text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE seq bigint;
BEGIN
  INSERT INTO admin_live_events (type, entity_id, zone_id, country) VALUES (p_type, p_entity, p_zone, p_country) RETURNING sequence INTO seq;
  PERFORM pg_notify('movera_admin_events', json_build_object('sequence', seq)::text);
END $$;

CREATE OR REPLACE FUNCTION admin_live_simple() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r jsonb := to_jsonb(NEW);
BEGIN
  -- TG_ARGV: event type, id column. The country only for a ticket without a zone and for its two alert kinds.
  PERFORM admin_live_publish(TG_ARGV[0], r ->> TG_ARGV[1], r ->> 'zone_id',
    CASE WHEN r ->> 'zone_id' IS NULL AND (TG_ARGV[0] = 'ticket.changed' OR (TG_ARGV[0] = 'alert.changed' AND r ->> 'kind' IN ('ticket_open', 'deletion_follow_up'))) THEN r ->> 'country' END);
  RETURN NULL;
END $$;

-- Alerts somebody already works on: the country the server found them in.
UPDATE admin_alert_records r SET country = l.country
  FROM admin_alerts_live l
 WHERE l.alert_id = r.alert_id AND r.zone_id IS NULL AND r.country IS NULL AND r.kind IN ('ticket_open', 'deletion_follow_up');

-- undo: (first the 0067 function, then what it no longer uses)
-- CREATE OR REPLACE FUNCTION admin_live_simple() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM admin_live_publish(TG_ARGV[0], to_jsonb(NEW) ->> TG_ARGV[1], to_jsonb(NEW) ->> 'zone_id'); RETURN NULL; END $$;
-- DROP FUNCTION IF EXISTS admin_live_publish(text, text, text, text);
-- ALTER TABLE admin_alert_records DROP COLUMN IF EXISTS country;
-- ALTER TABLE admin_live_events DROP COLUMN IF EXISTS country;
