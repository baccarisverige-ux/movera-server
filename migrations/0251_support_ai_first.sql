-- movera: no-transaction
-- Contract 0.18.323 (contract.json#supportDesk.aiFirst): in the support chat an AI answers first, a person after. Only
-- additions: a ticket without ai_state is a person's from the start, as every ticket until now. Everything is off until
-- a Super admin switches it on.

ALTER TABLE support_tickets
  -- thinking (it writes), talking (his turn), asked (is it solved? Yes / No), offered (in danger: do you want a person? Yes / No), handed (a person has it), solved (he said Yes).
  ADD COLUMN IF NOT EXISTS ai_state text,
  ADD COLUMN IF NOT EXISTS ai_since timestamptz,
  -- Danger was seen in it: staff are called although the AI has it.
  ADD COLUMN IF NOT EXISTS ai_danger boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS handed_at timestamptz,
  ADD COLUMN IF NOT EXISTS handed_reason text;
ALTER TABLE support_tickets DROP CONSTRAINT IF EXISTS support_tickets_ai_state_check;
ALTER TABLE support_tickets ADD CONSTRAINT support_tickets_ai_state_check
  CHECK (ai_state IS NULL OR ai_state IN ('thinking', 'talking', 'asked', 'offered', 'handed', 'solved')) NOT VALID;
ALTER TABLE support_tickets VALIDATE CONSTRAINT support_tickets_ai_state_check;

-- The chats the AI has now: read every 30 seconds.
CREATE INDEX CONCURRENTLY IF NOT EXISTS support_tickets_ai_has ON support_tickets (ai_since) WHERE ai_state IN ('thinking', 'talking', 'asked', 'offered');

-- One row per call, booked before the call is made: the limits count here, and one message is never asked twice.
-- No text of anybody is kept here.
CREATE TABLE IF NOT EXISTS support_ai_calls (
  call_id       text PRIMARY KEY,
  ticket_id     text NOT NULL,
  message_n     bigint NOT NULL,
  person        text NOT NULL CHECK (person IN ('rider', 'driver')),
  person_id     text NOT NULL,
  country       text,
  model         text NOT NULL,
  cost_microusd bigint NOT NULL CHECK (cost_microusd >= 0),
  booked_at     timestamptz NOT NULL,
  started_at    timestamptz,
  ended_at      timestamptz,
  result        text,
  input_tokens  integer,
  output_tokens integer,
  UNIQUE (ticket_id, message_n)
);
CREATE INDEX IF NOT EXISTS support_ai_calls_booked ON support_ai_calls (booked_at);
CREATE INDEX IF NOT EXISTS support_ai_calls_person ON support_ai_calls (person_id, booked_at);
CREATE INDEX IF NOT EXISTS support_ai_calls_ended ON support_ai_calls (ended_at DESC) WHERE ended_at IS NOT NULL;

-- Who the AI answers also while his country is off: the account's own id, never a phone number or a name. Starts empty.
CREATE TABLE IF NOT EXISTS support_ai_testers (
  person    text NOT NULL CHECK (person IN ('rider', 'driver')),
  person_id text NOT NULL,
  added_by  text NOT NULL,
  added_at  timestamptz NOT NULL,
  PRIMARY KEY (person, person_id)
);

-- One row, id 'all'; no row = every country off.
CREATE TABLE IF NOT EXISTS support_ai_settings (
  id         text PRIMARY KEY CHECK (id = 'all'),
  rev        integer NOT NULL DEFAULT 1,
  doc        jsonb NOT NULL,
  updated_at timestamptz NOT NULL,
  updated_by text
);

-- undo: (Rule 21: the test list, the settings and the counts would be lost, only with the owner's OK)
-- DROP TABLE IF EXISTS support_ai_settings;
-- DROP TABLE IF EXISTS support_ai_testers;
-- DROP TABLE IF EXISTS support_ai_calls;
-- DROP INDEX CONCURRENTLY IF EXISTS support_tickets_ai_has;
-- ALTER TABLE support_tickets DROP CONSTRAINT IF EXISTS support_tickets_ai_state_check;
-- ALTER TABLE support_tickets DROP COLUMN IF EXISTS handed_reason, DROP COLUMN IF EXISTS handed_at, DROP COLUMN IF EXISTS ai_danger, DROP COLUMN IF EXISTS ai_since, DROP COLUMN IF EXISTS ai_state;
