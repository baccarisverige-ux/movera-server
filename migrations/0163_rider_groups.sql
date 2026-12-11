-- v0.18.210 (contract.json#riderGroups; Lane C job 1, Rules plan/LANE-C-JOB1-STEPS-S2.md): rider groups for Admin > Riders >
-- Promotions > Groups. New tables only (Rule 21 additive, Rule 46: nothing on a busy table is rewritten or locked).
-- A group has NO promotion and NO dates. The built-in segments (new, loyal, inactive) live here, one definition (Fable
-- round 3 fix 1); their rules are contract.json#riderGroups.builtIns word for word. The nightly recount ships OFF.

CREATE TABLE IF NOT EXISTS rider_groups (
  group_id text PRIMARY KEY,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  -- null only for a built-in (every country).
  country char(2),
  built_in_key text UNIQUE CHECK (built_in_key IN ('new', 'loyal', 'inactive')),
  hint text,
  rules jsonb NOT NULL DEFAULT '[]',
  max_riders integer CHECK (max_riders IS NULL OR max_riders BETWEEN 1 AND 1000000),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  members integer NOT NULL DEFAULT 0,
  waiting integer NOT NULL DEFAULT 0,
  last_counted_at timestamptz,
  -- The bounded recount (contract.json#riderGroups.recount): idle | requested | running | partial, the last riderId read.
  recount_state text NOT NULL DEFAULT 'idle' CHECK (recount_state IN ('idle', 'requested', 'running', 'partial')),
  recount_cursor text,
  recount_started_at timestamptz,
  recount_riders_read integer NOT NULL DEFAULT 0,
  version integer NOT NULL DEFAULT 1,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  CHECK (country IS NOT NULL OR built_in_key IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS rider_groups_country ON rider_groups (country, status);
CREATE INDEX IF NOT EXISTS rider_groups_recount ON rider_groups (recount_state) WHERE recount_state <> 'idle';

-- Members and the wait list. first_matched_at is kept while the rider keeps matching (stable order, fix 3).
CREATE TABLE IF NOT EXISTS rider_group_members (
  group_id text NOT NULL REFERENCES rider_groups (group_id),
  rider_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('member', 'waiting')),
  first_matched_at timestamptz NOT NULL,
  PRIMARY KEY (group_id, rider_id)
);
CREATE INDEX IF NOT EXISTS rider_group_members_order ON rider_group_members (group_id, first_matched_at, rider_id);
-- Account erasure deletes a rider's rows (fix 4).
CREATE INDEX IF NOT EXISTS rider_group_members_rider ON rider_group_members (rider_id);

-- A running recount's matches; members change only when every batch of the run is done.
CREATE TABLE IF NOT EXISTS rider_group_recount_hits (
  group_id text NOT NULL REFERENCES rider_groups (group_id),
  rider_id text NOT NULL,
  PRIMARY KEY (group_id, rider_id)
);
CREATE INDEX IF NOT EXISTS rider_group_recount_hits_rider ON rider_group_recount_hits (rider_id);

-- Which promotions use a group (written by the promotion job; empty today). Fix 6: an active use blocks archive / rule changes.
CREATE TABLE IF NOT EXISTS rider_group_uses (
  group_id text NOT NULL REFERENCES rider_groups (group_id),
  promotion_id text NOT NULL,
  promotion_name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (group_id, promotion_id)
);

-- One row: the nightly recount (ships OFF), its local hour and the per-run time limit.
CREATE TABLE IF NOT EXISTS rider_group_settings (
  id integer PRIMARY KEY CHECK (id = 1),
  nightly_recount_on boolean NOT NULL DEFAULT false,
  recount_hour_local integer NOT NULL DEFAULT 3 CHECK (recount_hour_local BETWEEN 0 AND 23),
  run_seconds integer NOT NULL DEFAULT 60 CHECK (run_seconds BETWEEN 5 AND 600),
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);
INSERT INTO rider_group_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- Preview limit: 5 a minute per admin (fix 2).
CREATE TABLE IF NOT EXISTS rider_group_preview_hits (
  admin_id text NOT NULL,
  minute timestamptz NOT NULL,
  hits integer NOT NULL DEFAULT 0,
  PRIMARY KEY (admin_id, minute)
);

INSERT INTO rider_groups (group_id, name, country, built_in_key, hint, rules) VALUES
  ('rgp_new', 'New riders', NULL, 'new', 'Joined in the last 7 days', '[{"key": "joined_days_ago", "op": "lte", "value": 6}]'),
  ('rgp_loyal', 'Loyal riders', NULL, 'loyal', 'With Movera 3+ months and ride often', '[{"key": "joined_days_ago", "op": "gte", "value": 90}, {"key": "rides", "op": "gte", "value": 4, "periodDays": 30}]'),
  ('rgp_inactive', 'Inactive', NULL, 'inactive', 'No ride in the last 30 days', '[{"key": "joined_days_ago", "op": "gte", "value": 7}, {"key": "last_ride_days_ago", "op": "gte", "value": 30}]')
ON CONFLICT (group_id) DO NOTHING;

-- undo:
-- DROP TABLE IF EXISTS rider_group_preview_hits, rider_group_settings, rider_group_uses, rider_group_recount_hits, rider_group_members, rider_groups;
