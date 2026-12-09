-- v0.18.211 (contract.json#homeCards; Rules plan/HOMECARDS-JOB1-STEPS-S3.md S-2 + Fable fixes J): Home cards, default
-- cards with pictures, per country (the admin's top country selector). One row per card, one sealed webp per card
-- (AES-256-GCM with the documents key, like document_files), and the per-country switch home.cards.serve (off).
-- Every country with a zone starts with its plan_ahead card (today's card: the app's own texts and picture), on, order 0.
-- Additive only (Rule 21): new tables, no change to existing ones; nothing locks a running table (Rule 46).
CREATE TABLE IF NOT EXISTS home_cards (
  card_id text PRIMARY KEY,
  country text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  kind text NOT NULL CHECK (kind IN ('plan_ahead', 'default')),
  is_on boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL CHECK (sort_order >= 0),
  title jsonb,                 -- { sv, en, fr }; NULL on the plan_ahead card
  body jsonb,
  button jsonb,
  alt jsonb,                   -- the picture's spoken label, required once a picture is set
  action text NOT NULL CHECK (action IN ('open_schedule', 'open_plan_ride', 'open_safety', 'open_promotion_details')),
  colour text NOT NULL CHECK (colour ~ '^#[0-9A-F]{6}$'),
  image_version integer NOT NULL DEFAULT 0 CHECK (image_version >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);
CREATE UNIQUE INDEX IF NOT EXISTS home_cards_one_plan_ahead ON home_cards (country) WHERE kind = 'plan_ahead';
CREATE INDEX IF NOT EXISTS home_cards_country_order ON home_cards (country, sort_order);
CREATE TABLE IF NOT EXISTS home_card_images (
  card_id text PRIMARY KEY REFERENCES home_cards (card_id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version >= 1),
  media_type text NOT NULL CHECK (media_type = 'image/webp'),
  width integer NOT NULL,
  height integer NOT NULL,
  byte_size integer NOT NULL,
  key_id text NOT NULL,
  iv bytea NOT NULL,
  tag bytea NOT NULL,
  ciphertext bytea NOT NULL,
  uploaded_at timestamptz NOT NULL,
  uploaded_by text
);
CREATE TABLE IF NOT EXISTS home_card_settings (
  country text PRIMARY KEY CHECK (country ~ '^[A-Z]{2}$'),
  serve boolean NOT NULL DEFAULT false,   -- home.cards.serve: off until the owner turns it on per country
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);
INSERT INTO home_cards (card_id, country, kind, is_on, sort_order, action, colour)
SELECT 'hc_planahead' || lower(z.country), z.country, 'plan_ahead', true, 0, 'open_schedule', '#30506E'
FROM (SELECT DISTINCT country FROM zones) z
ON CONFLICT DO NOTHING;
-- undo:
-- DROP TABLE IF EXISTS home_card_settings;
-- DROP TABLE IF EXISTS home_card_images;
-- DROP TABLE IF EXISTS home_cards;
