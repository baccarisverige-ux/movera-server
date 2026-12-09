-- NEW CATEGORIES (Rules plan/NEWCAT-STEPS-S1.md S-2, F, I; contract 0.18.212 reserved): five new catalog rows, all OFF
-- (a catalog row is offered only once the admin adds it to a zone's pricing / app documents and switches its car rule
-- on per country). Normal rows (owner "I can switch off on"): no lock, no legal gate.
-- Booster seat = the existing child_seat extra relabelled (key kept, Rule 21); Pet = the existing pet row (unchanged).
-- Car features (wheelchair ramp, straps, child seat) count only after admin approval: vehicles.features_status.
-- No gender column, field or value anywhere (Fable condition 1).
-- Additive only (Rule 21, Rule 46): INSERT ... ON CONFLICT DO NOTHING, a nullable column without default, a guarded relabel.
INSERT INTO categories (category_id, label, line, seats, built_in, sort) VALUES
  ('wheelchair', 'Wheelchair', '{"sv": "Bil med ramp för rullstol", "fr": "Véhicule avec rampe pour fauteuil roulant", "en": "Car with a wheelchair ramp"}', 4, false, 20),
  ('premium_electric', 'Premium Electric', '{"sv": "Eldrivna premiumbilar, toppförare", "fr": "Voitures électriques haut de gamme, meilleurs chauffeurs", "en": "Electric premium cars, top-rated drivers"}', 4, false, 21),
  ('women_for_women', 'Women for women', '{"sv": "Kvinnliga förare för kvinnor", "fr": "Conductrices pour femmes", "en": "Women drivers for women"}', 4, false, 22),
  ('courier', 'Courier', '{"sv": "Skicka paket med bil", "fr": "Envoyez vos colis en voiture", "en": "Send parcels by car"}', 2, false, 23),
  ('transport', 'Transport', '{"sv": "Skåpbil för större saker", "fr": "Utilitaire pour les objets volumineux", "en": "Van for bigger items"}',
    COALESCE((SELECT seats FROM categories WHERE category_id = 'xl'), 6), false, 24)
ON CONFLICT (category_id) DO NOTHING;

-- Booster seat: only while the admin has not renamed the seed row (the default label / line stay otherwise).
UPDATE categories SET label = 'Booster seat', updated_at = now() WHERE category_id = 'child_seat' AND label = 'Child Seat';
UPDATE categories SET line = '{"sv": "Bil med bälteskudde för barn", "fr": "Voiture avec rehausseur pour enfant", "en": "Car with a booster seat for children"}'::jsonb, updated_at = now()
  WHERE category_id = 'child_seat' AND line = '{"sv": "Bil med babystol eller barnstol", "fr": "Voiture avec siège bébé ou enfant", "en": "Car with a baby or child seat"}'::jsonb;

-- NULL = no features declared; pending = the driver declared them; approved / rejected = the admin's decision.
ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS features_status text;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vehicles_features_status') THEN
    ALTER TABLE vehicles ADD CONSTRAINT vehicles_features_status CHECK (features_status IN ('pending', 'approved', 'rejected')) NOT VALID;
  END IF;
END $$;
-- undo:
-- ALTER TABLE vehicles DROP CONSTRAINT IF EXISTS vehicles_features_status;
-- ALTER TABLE vehicles DROP COLUMN IF EXISTS features_status;
-- UPDATE categories SET label = 'Child Seat' WHERE category_id = 'child_seat' AND label = 'Booster seat';
-- DELETE FROM categories WHERE category_id IN ('wheelchair', 'premium_electric', 'women_for_women', 'courier', 'transport') AND built_in = false;
