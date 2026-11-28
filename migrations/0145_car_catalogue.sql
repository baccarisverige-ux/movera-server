-- v0.18.178 (contract.json#carCatalogue; owner 2026-11-28 "car make/model picker ... admin can add more, 'Annat' lets
-- driver type"; Rules plan/PLAN-0.18.178-car-catalogue.md, GM conditions 3/4): the car catalogue the driver picks from.
-- Additive only (Rule 21). The rows are NOT in this file: src/carCatalogue/seed.ts inserts them at boot from
-- data/car-catalogue (in the image) with ON CONFLICT (id) DO NOTHING, so an admin rename or hide is never undone.
-- New tables only, plus two nullable columns with no default on vehicles (no rewrite, no lock beyond a moment).
CREATE TABLE IF NOT EXISTS car_makes (
  make_id text PRIMARY KEY,                 -- slug of the seed name (skoda, mercedes-benz) or 'a-' + uuid (admin); never changes
  name text NOT NULL,                       -- shown and stored on cars; an admin may rename it (cars keep their string)
  name_key text NOT NULL,                   -- lower case, accents removed: one make per key (hidden rows count)
  hidden boolean NOT NULL DEFAULT false,    -- admin's; the seed never writes it after the insert
  source text NOT NULL CHECK (source IN ('eea', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS car_makes_name_key ON car_makes (name_key);
CREATE TABLE IF NOT EXISTS car_models (
  model_id text PRIMARY KEY,                -- make_id + '.' + slug (volkswagen.id-4) or 'a-' + uuid (admin); never changes
  make_id text NOT NULL REFERENCES car_makes (make_id),
  name text NOT NULL,
  name_key text NOT NULL,
  hidden boolean NOT NULL DEFAULT false,
  source text NOT NULL CHECK (source IN ('eea', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS car_models_make_name_key ON car_models (make_id, name_key);
-- One row per seed data set (data/car-catalogue/manifest.json sha256): the boot seed is skipped when its hash is here.
CREATE TABLE IF NOT EXISTS car_catalogue_seed_runs (
  manifest_sha text PRIMARY KEY,
  makes integer NOT NULL,
  models integer NOT NULL,
  seeded_at timestamptz NOT NULL DEFAULT now()
);
-- null = typed by hand (Annat). No foreign key: a car keeps its strings whatever happens to the catalogue.
ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS make_id text;
ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS model_id text;
-- undo: (Rule 21: only with the owner's OK, the admin's catalogue edits and the cars' picks would be lost)
-- ALTER TABLE vehicles DROP COLUMN IF EXISTS model_id;
-- ALTER TABLE vehicles DROP COLUMN IF EXISTS make_id;
-- DROP TABLE IF EXISTS car_catalogue_seed_runs;
-- DROP TABLE IF EXISTS car_models;
-- DROP TABLE IF EXISTS car_makes;
