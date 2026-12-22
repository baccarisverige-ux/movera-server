-- Payment audit 6 (Fable 1, 2026-12-22): a marker, no table or column changes. A card ride that never had a hold (Movera
-- credit covered the whole price at booking) and still owes a card part at its end is charged on the saved card. That
-- holds only for rides that END AFTER this file ran: the runner writes the moment in schema_migrations.applied_at, and
-- src/payments/cardPays.ts noHoldFrom reads it. No row = nobody is charged. Do not rename this file.
SELECT 1;

-- undo:
-- SELECT 1;
