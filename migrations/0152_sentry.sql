-- v0.18.196 (contract.json#sentry; owner 2026-12-02 "Yes, add Sentry" (EU), "Owner + support role"; Rules plan/NUMBERS.md):
-- the per-app Sentry switch (one row) and one row per admin view of a Sentry issue (who, which role, which person, revealed or not).
-- Additive only (Rule 21): new tables, no change to existing ones; nothing locks a running table (Rule 46).
CREATE TABLE IF NOT EXISTS sentry_settings (
  id smallint PRIMARY KEY CHECK (id = 1),
  rider_on boolean NOT NULL DEFAULT true,
  driver_on boolean NOT NULL DEFAULT true,
  admin_on boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sentry_views (
  view_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id text NOT NULL,
  admin_role text NOT NULL,
  app text NOT NULL CHECK (app IN ('rider', 'driver', 'admin')),
  issue_id text NOT NULL,
  persons jsonb NOT NULL DEFAULT '[]'::jsonb,  -- "role:subjectId" of the people shown (never a name or phone)
  revealed boolean NOT NULL,                   -- true = the first name and phone were shown (roles super and support only)
  viewed_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS sentry_views_viewed ON sentry_views (viewed_at DESC);
CREATE INDEX IF NOT EXISTS sentry_views_admin ON sentry_views (admin_id, viewed_at DESC);
-- undo:
-- DROP TABLE IF EXISTS sentry_views;
-- DROP TABLE IF EXISTS sentry_settings;
