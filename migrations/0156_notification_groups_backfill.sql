-- movera: no-transaction
-- v0.18.202 (contract.json#driverNoticeGroups): the old driver rows get their group and important from the contract
-- table (a copy of contracts/fixtures/notice_groups.json, checked entry for entry by
-- test/notifications/notice_groups_v0_18_202.test.ts) except support_reply, which the backfill leaves important false (Fable
-- 2026-12-05: old support answers stay not important; only new ones are): exact kind first, then the longest wildcard (kind ending in _*).
-- Rule 46: batches of 5,000 rows, each committed on its own (no long row locks); safe to run again (only rows with
-- notice_group NULL and a matching kind change). Then the unread-by-person-and-group index, built CONCURRENTLY.
CREATE TABLE IF NOT EXISTS notice_group_map_0156 (kind text PRIMARY KEY, notice_group text NOT NULL, important boolean NOT NULL);
INSERT INTO notice_group_map_0156 (kind, notice_group, important) VALUES
    ('reservation_*', 'trips', false),
    ('reservation_reminder', 'trips', true),
    ('reservation_go_online', 'trips', true),
    ('reservation_leave_now', 'trips', true),
    ('reservation_late_risk', 'trips', true),
    ('reservation_changed', 'trips', true),
    ('reservation_change_ask', 'trips', true),
    ('reservation_lost', 'trips', true),
    ('reservation_unassigned', 'trips', true),
    ('reservation_taken_back', 'trips', true),
    ('heading_not_to_rider', 'trips', true),
    ('trip_taken_back', 'trips', true),
    ('next_trip_cancelled', 'trips', true),
    ('driver_trip_update', 'trips', true),
    ('route_change', 'trips', false),
    ('ride_check', 'trips', true),
    ('driver_pay_changed', 'trips', false),
    ('payout_sent', 'money', false),
    ('earnings_summary', 'money', false),
    ('fleet_*', 'account', false),
    ('document_*', 'account', false),
    ('document_rejected', 'account', true),
    ('document_expired', 'account', true),
    ('vehicle_*', 'account', false),
    ('vehicle_rejected', 'account', true),
    ('vehicle_blocked', 'account', true),
    ('finish_sign_up', 'account', false),
    ('driver_pay_movera', 'account', true),
    ('driver_refund_taken', 'account', false),
    ('signed_in_elsewhere', 'account', true),
    ('phone_changed', 'account', true),
    ('email_changed', 'account', true),
    ('review_warning', 'account', true),
    ('set_offline', 'account', true),
    ('support_reply', 'messages', false),
    ('movera_message', 'messages', true)
ON CONFLICT (kind) DO UPDATE SET notice_group = EXCLUDED.notice_group, important = EXCLUDED.important;
DO $$
DECLARE n integer;
BEGIN
  LOOP
    WITH batch AS (
      SELECT x.notification_id, m.notice_group, m.important
      FROM (SELECT notification_id, kind FROM notifications
            WHERE audience = 'driver' AND notice_group IS NULL
              AND EXISTS (SELECT 1 FROM notice_group_map_0156 g WHERE g.kind = notifications.kind OR (g.kind LIKE '%\_*' AND notifications.kind LIKE replace(g.kind, '*', '%')))
            LIMIT 5000) x
      CROSS JOIN LATERAL (
        SELECT g.notice_group, g.important FROM notice_group_map_0156 g
        WHERE g.kind = x.kind OR (g.kind LIKE '%\_*' AND x.kind LIKE replace(g.kind, '*', '%'))
        ORDER BY (g.kind = x.kind) DESC, length(g.kind) DESC LIMIT 1) m
    )
    UPDATE notifications t SET notice_group = b.notice_group, important = b.important FROM batch b WHERE t.notification_id = b.notification_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    EXIT WHEN n = 0;
    COMMIT;
  END LOOP;
END $$;
DROP TABLE IF EXISTS notice_group_map_0156;
CREATE INDEX CONCURRENTLY IF NOT EXISTS notifications_unread_group ON notifications (audience, subject_id, notice_group) WHERE read_at IS NULL AND bell = true;
-- undo:
-- DROP INDEX CONCURRENTLY IF EXISTS notifications_unread_group;
-- (the backfilled values go with 0154's undo: DROP COLUMN notice_group / important)
