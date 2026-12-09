-- v0.18.208 (contract.json#categoryBadge, Rules plan/JOB1-STEPS-S1.md S-2): one badge per ride category, set in admin
-- Riders > Promotions > Badges & look (PUT /admin/categories/{categoryId}/badge). NULL = no badge set (the rider app
-- keeps its built-in RECOMMENDED / FASTER). Served to riders only while the zone's pricing.category.badge.serve is on.
-- Additive only (Rule 21): a nullable column without a default; no rewrite (Rule 46).
ALTER TABLE categories ADD COLUMN IF NOT EXISTS badge jsonb;
-- Seeds so today's RECOMMENDED / FASTER keep showing once the switch is on. Owner 2026-12-09 ("so black like contour
-- recommended"): the economy badge is black #111111. Only an empty badge is filled.
UPDATE categories SET badge = '{"on": true, "always": true, "preset": "recommended", "text": {"sv": "Rekommenderad", "en": "Recommended", "fr": "Recommandé"}, "colour": "#111111"}'::jsonb
  WHERE category_id = 'economy' AND badge IS NULL;
UPDATE categories SET badge = '{"on": true, "always": false, "preset": "faster", "text": {"sv": "Snabbare", "en": "Faster", "fr": "Plus rapide"}, "colour": "#2563EB"}'::jsonb
  WHERE category_id = 'priority' AND badge IS NULL;
-- v0.18.208 (contract.json#rideProfile, JOB1-STEPS-S1 J.2): the rider's Personal | Business ride profile. A constant
-- default: no table rewrite. The check is added NOT VALID, then validated in its own statement (Rule 46: no long lock).
ALTER TABLE riders ADD COLUMN IF NOT EXISTS ride_profile text NOT NULL DEFAULT 'personal';
ALTER TABLE riders ADD CONSTRAINT riders_ride_profile_check CHECK (ride_profile IN ('personal', 'business')) NOT VALID;
ALTER TABLE riders VALIDATE CONSTRAINT riders_ride_profile_check;
-- undo:
-- ALTER TABLE riders DROP COLUMN IF EXISTS ride_profile;
-- ALTER TABLE categories DROP COLUMN IF EXISTS badge;
