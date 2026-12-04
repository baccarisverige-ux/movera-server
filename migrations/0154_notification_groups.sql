-- v0.18.202 (contract.json#driverNoticeGroups; owner 2026-12-04 driver "Meddelanden" tab, Fable decisions):
-- Notification.group and Notification.important stored on each row (set by notify() from contracts/fixtures/notice_groups.json).
-- Additive only (Rule 21). Rule 46: ADD COLUMN with a constant default changes no row and holds the lock only for the
-- catalog update; the CHECK is added NOT VALID, then validated (light lock).
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS notice_group text;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS important boolean NOT NULL DEFAULT false;
ALTER TABLE notifications ADD CONSTRAINT notifications_notice_group_check CHECK (notice_group IN ('trips', 'money', 'account', 'messages')) NOT VALID;
ALTER TABLE notifications VALIDATE CONSTRAINT notifications_notice_group_check;
-- undo:
-- ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_notice_group_check;
-- ALTER TABLE notifications DROP COLUMN IF EXISTS important;
-- ALTER TABLE notifications DROP COLUMN IF EXISTS notice_group;
