-- v0.18.193 (job 0.18.187, renumbered 2026-12-01 from migration 0147; contract.json#diagnosticTrace; owner 2026-11-29 "Could u add log in different area all kind to find bugs?",
-- "I want bug log for each functionality of both apps"; Rules plan/PLAN-0.18.187-diagnostic-trace.md): the apps'
-- diagnostic traces and the admin panel's own (app admin; owner addition 2026-11-29) (scrubbed, at most 30 days), the admin's per-person trace switch and the trace settings (one row).
-- Additive only (Rule 21): new tables, no change to existing ones.
CREATE TABLE IF NOT EXISTS app_traces (
  trace_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  app text NOT NULL CHECK (app IN ('driver', 'rider', 'admin')),
  actor text NOT NULL CHECK (actor IN ('driver', 'rider', 'admin')),
  subject_id text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('error', 'suspicious', 'switch')),
  detail text,
  platform text,
  app_version text,
  event_count integer NOT NULL,
  events jsonb NOT NULL,
  received_at timestamptz NOT NULL,
  error_id text                                -- the crash group this error trace belongs to (same device, within 2 min)
);
CREATE INDEX IF NOT EXISTS app_traces_received ON app_traces (received_at DESC, trace_id DESC);
CREATE INDEX IF NOT EXISTS app_traces_error ON app_traces (error_id) WHERE error_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS app_traces_person ON app_traces (actor, subject_id, received_at DESC);
CREATE TABLE IF NOT EXISTS trace_switches (
  actor text NOT NULL CHECK (actor IN ('driver', 'rider', 'admin')),
  subject_id text NOT NULL,
  until timestamptz NOT NULL,
  set_by text,
  set_at timestamptz NOT NULL,
  PRIMARY KEY (actor, subject_id)
);
CREATE TABLE IF NOT EXISTS trace_settings (
  id smallint PRIMARY KEY CHECK (id = 1),
  enabled boolean NOT NULL DEFAULT true,        -- the master switch
  driver_on boolean NOT NULL DEFAULT true,      -- owner 2026-11-29 "clear separation for each app and admin panel": one switch per app
  rider_on boolean NOT NULL DEFAULT true,
  admin_on boolean NOT NULL DEFAULT true,
  keep_days integer NOT NULL DEFAULT 30 CHECK (keep_days BETWEEN 1 AND 30),
  every_minutes integer NOT NULL DEFAULT 10 CHECK (every_minutes BETWEEN 1 AND 60),
  default_hours integer NOT NULL DEFAULT 24 CHECK (default_hours BETWEEN 1 AND 168),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- undo:
-- DROP TABLE IF EXISTS trace_settings;
-- DROP TABLE IF EXISTS trace_switches;
-- DROP TABLE IF EXISTS app_traces;
