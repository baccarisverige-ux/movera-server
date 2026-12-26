-- R13 (owner 2026-12-24, plan/reports/server-routes/PROOF-ORDER.md R13, 3B row 134): a complete preview remembers the
-- price inputs of the ride it was made for (drop-off, stops, category, payment method, booked fare, route changes, the
-- admin's pay change, surge, extras, quote) as one key. A preview made before any later change of those is never the
-- price: complete answers 409 price_changed with a fresh preview. The driver's movement and the timers do not change the
-- key. Previews written by an older server copy keep NULL and today's rule.
ALTER TABLE complete_previews ADD COLUMN IF NOT EXISTS price_key text;

-- undo:
-- ALTER TABLE complete_previews DROP COLUMN IF EXISTS price_key;
