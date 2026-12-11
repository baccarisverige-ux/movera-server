-- v0.18.213 draft (contract.json#promotions.quote, #promotions.cards; Lane B job 2 step b2, the wiring). Additive only
-- (Rule 21, Rule 46): two new nullable columns (ADD COLUMN without a default takes no table rewrite) and one new table.
-- 1. quotes.applied_discount: the discount a quote was given. NULL = none (every quote today, and every quote while
--    CountryRules.promotions.enabled is off). The value is the engine's answer { source, id, amountMinor, percentOff,
--    capMinor, paidBy }: the price lock a booking holds.
-- 2. promotion_cards: the picture inside the rider's Home promotion tab (owner 2026-12-11), chosen by admin: PNG or WebP,
--    360x300 px (120x100 pt at 3x), at most 400 KB, with its spoken label in sv / en / fr. Marketing pictures, public by
--    an unguessable id + content hash; never deleted, only archived. No secrets are stored.
-- 3. promotions.card_id: the card of a promotion (NULL on a draft made before it had one; a start needs one).
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS applied_discount jsonb;

CREATE TABLE IF NOT EXISTS promotion_cards (
  card_id     text PRIMARY KEY,
  name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  alt         jsonb NOT NULL,
  media_type  text NOT NULL CHECK (media_type IN ('image/png', 'image/webp')),
  width       integer NOT NULL,
  height      integer NOT NULL,
  byte_size   integer NOT NULL CHECK (byte_size > 0),
  sha256      text NOT NULL,
  bytes       bytea NOT NULL,
  built_in    boolean NOT NULL DEFAULT false,
  archived_at timestamptz,
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE promotions ADD COLUMN IF NOT EXISTS card_id text;

-- Run by hand only; drops the stored discounts of open quotes and the card pictures, never money records.
-- undo:
-- ALTER TABLE promotions DROP COLUMN IF EXISTS card_id;
-- DROP TABLE IF EXISTS promotion_cards;
-- ALTER TABLE quotes DROP COLUMN IF EXISTS applied_discount;
