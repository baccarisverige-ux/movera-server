-- Contract v0.18.231 (contract.json#supportDesk autoMessages, finish, feedback, adminState, autoFree, personUnread; owner
-- 2026-12-22): what the support chat keeps. Additive only (Rule 21, Rule 46): new columns (nullable, or with a constant
-- default: no table rewrite) and one new table; every statement runs again safely. Nothing removed or renamed.

-- An automatic message: its `when` (autoMessages.message). NULL = written by a person.
ALTER TABLE ticket_messages ADD COLUMN IF NOT EXISTS auto text;

-- taken_at: when the present staff member got the ticket. left_*: the last time it was left (left | auto | staff_off).
-- worked_by: the staff members who took or answered it, oldest first (each is greeted once, and "worked before").
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS taken_at timestamptz;
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS left_at timestamptz;
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS left_reason text;
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS left_by text;
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS worked_by text[] NOT NULL DEFAULT '{}';
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS feedback_stars smallint;

-- personUnread: the place (ticket_messages.n) up to which the person has read. A ticket from before this release starts
-- as read: its value is the newest message of now; a new ticket starts at 0.
DO $$
BEGIN
  EXECUTE format('ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS person_read_n bigint NOT NULL DEFAULT %s',
    (SELECT coalesce(max(n), 0) FROM ticket_messages));
  ALTER TABLE support_tickets ALTER COLUMN person_read_n SET DEFAULT 0;
END $$;

-- What was sent automatically per silence, so two sweeps or two servers never send one twice.
CREATE TABLE IF NOT EXISTS ticket_auto_sent (
  ticket_id  text NOT NULL REFERENCES support_tickets (ticket_id),
  key        text NOT NULL,
  sent_at    timestamptz NOT NULL,
  PRIMARY KEY (ticket_id, key)
);

-- Who answered a ticket before this release has worked on it (never greeted as a new person).
UPDATE support_tickets t SET worked_by = m.staff
  FROM (SELECT ticket_id, array_agg(admin_id ORDER BY first_n) AS staff
          FROM (SELECT ticket_id, admin_id, min(n) AS first_n FROM ticket_messages WHERE sender = 'support' AND admin_id IS NOT NULL GROUP BY ticket_id, admin_id) a
         GROUP BY ticket_id) m
 WHERE t.ticket_id = m.ticket_id AND t.worked_by = '{}';
-- A chat that is held now counts from the release (its real time is not known), so nothing is freed at once.
UPDATE support_tickets SET taken_at = now() WHERE assigned_admin_id IS NOT NULL AND taken_at IS NULL AND status IN ('open', 'pending');
-- Plan job 19: a closed or solved ticket is held by nobody, so a colleague can reopen it.
UPDATE support_tickets SET assigned_admin_id = NULL WHERE assigned_admin_id IS NOT NULL AND status IN ('resolved', 'closed');

-- undo:
-- DROP TABLE IF EXISTS ticket_auto_sent;
-- ALTER TABLE support_tickets DROP COLUMN IF EXISTS person_read_n, DROP COLUMN IF EXISTS feedback_stars, DROP COLUMN IF EXISTS worked_by, DROP COLUMN IF EXISTS left_by, DROP COLUMN IF EXISTS left_reason, DROP COLUMN IF EXISTS left_at, DROP COLUMN IF EXISTS taken_at;
-- ALTER TABLE ticket_messages DROP COLUMN IF EXISTS auto;
