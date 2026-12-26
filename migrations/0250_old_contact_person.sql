-- movera: no-transaction
-- OLD CONTACTS GO WITH THE ERASE (owner 2026-12-25 "Yes, 30 days"): the message row to the number or e-mail a person had
-- before says whose it is, so the erase of an account finds the contacts he had before.
-- Additive only (Rule 21, Rule 46): two nullable columns, no default, no rewrite. NULL = written by a server version from
-- before, or no single person matches. The index is built CONCURRENTLY. IF NOT EXISTS, so it runs again safely.
ALTER TABLE outbound_notices ADD COLUMN IF NOT EXISTS actor text;        -- 'rider' | 'driver'
ALTER TABLE outbound_notices ADD COLUMN IF NOT EXISTS subject_id text;   -- rider_id / driver_id

-- Older rows: the change saves the message row and the person's bell notice in one step, with the same kind and the same
-- time (as 0100 reads it). Filled only where exactly one person matches.
UPDATE outbound_notices o SET actor = m.audience, subject_id = m.subject_id
FROM (
  SELECT x.notice_id, min(n.audience) AS audience, min(n.subject_id) AS subject_id
  FROM outbound_notices x JOIN notifications n ON n.kind = x.kind AND n.created_at = x.created_at
  WHERE x.subject_id IS NULL AND n.audience IN ('rider', 'driver')
  GROUP BY x.notice_id HAVING count(DISTINCT (n.audience, n.subject_id)) = 1
) m
WHERE m.notice_id = o.notice_id AND o.subject_id IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS outbound_notices_person ON outbound_notices (actor, subject_id) WHERE subject_id IS NOT NULL;

-- undo:
-- DROP INDEX CONCURRENTLY IF EXISTS outbound_notices_person;
-- ALTER TABLE outbound_notices DROP COLUMN IF EXISTS subject_id;
-- ALTER TABLE outbound_notices DROP COLUMN IF EXISTS actor;
