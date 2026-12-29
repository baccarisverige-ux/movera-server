-- contract.json#kpis.money.cardLosses (0.18.343): KpiDay.cardLosses of a summarized day, the card money of the day's
-- trips that did not stay with Movera (lost bank disputes, written-off card debts). Additive, nullable, no default, no
-- rewrite of the table; NULL on rows summed before this migration (the field is then absent). Safe to run twice.
ALTER TABLE kpi_days ADD COLUMN IF NOT EXISTS card_losses_minor bigint;
-- undo:
-- ALTER TABLE kpi_days DROP COLUMN IF EXISTS card_losses_minor;
