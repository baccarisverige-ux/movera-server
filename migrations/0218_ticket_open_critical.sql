-- Contract v0.18.231 (contract.json#alertDesk.ticketOpenRelease; owner 2026-12-22): ONCE, with the server release: in
-- every country whose alert settings are saved, the level of "Support ticket waiting" becomes critical. Nothing else in
-- the document changes; rev + 1; one audit row per country. A country that never saved has critical by default. The audit
-- row also marks it as done, so a second run never undoes a level staff chose afterwards.
WITH saved AS (
  SELECT country, settings #>> '{kinds,ticket_open,level}' AS level,
         CASE WHEN jsonb_typeof(settings -> 'kinds') = 'object' THEN settings -> 'kinds' ELSE '{}'::jsonb END AS kinds
    FROM admin_alert_book b
   WHERE jsonb_typeof(settings) = 'object' AND settings <> '{}'::jsonb
     AND settings #>> '{kinds,ticket_open,level}' IS DISTINCT FROM 'critical'
     AND NOT EXISTS (SELECT 1 FROM admin_audit a WHERE a.action = 'alert.settings' AND a.target_id = b.country || ':settings' AND a.detail ->> 'reason' = 'release 0.18.231')
     FOR UPDATE
), changed AS (
  UPDATE admin_alert_book b
     SET settings = b.settings || jsonb_build_object('kinds', s.kinds || jsonb_build_object('ticket_open',
           CASE WHEN jsonb_typeof(s.kinds -> 'ticket_open') = 'object' THEN s.kinds -> 'ticket_open' ELSE '{}'::jsonb END || '{"level": "critical"}'::jsonb)),
         rev = b.rev + 1, updated_at = now()
    FROM saved s WHERE s.country = b.country
  RETURNING b.country, s.level
)
INSERT INTO admin_audit (admin_id, action, target_type, target_id, detail)
SELECT NULL, 'alert.settings', 'alert_book', country || ':settings', jsonb_build_object('reason', 'release 0.18.231', 'before', level, 'after', 'critical') FROM changed;

-- undo: (the level each country had is in its audit row; rev goes up, so an open admin page loads the settings again)
-- UPDATE admin_alert_book b SET settings = jsonb_set(b.settings, '{kinds,ticket_open,level}', a.detail -> 'before'), rev = b.rev + 1 FROM admin_audit a WHERE a.action = 'alert.settings' AND a.target_id = b.country || ':settings' AND a.detail ->> 'reason' = 'release 0.18.231' AND a.detail ->> 'before' IS NOT NULL;
