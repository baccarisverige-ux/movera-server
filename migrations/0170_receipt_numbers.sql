-- movera: no-transaction
-- v0.18.209 (contract.json#moveraCredit.receiptNumber and .taximeter; owner 2026-12-11; Fable build order B): a running
-- receipt number per country and year (SE-2027-000123), given once at the paid end of every trip, never reused, gap-free;
-- and the taximeter line setting kept on the trip at accept. Additive only (Rule 21): one new table, three nullable trip
-- columns, one partial unique index built CONCURRENTLY (Rule 46). Every statement re-runs safely.
-- receipt_sequences: one counter row per country and year; the paid end's transaction takes the next number with an
-- UPDATE … RETURNING on its row (a row lock until commit), so a rolled-back completion takes none (no gap).
CREATE TABLE IF NOT EXISTS receipt_sequences (
  country text NOT NULL,
  year integer NOT NULL,
  last_number bigint NOT NULL DEFAULT 0 CHECK (last_number >= 0),
  PRIMARY KEY (country, year)
);
-- trips.receipt_number: set once in the paid end's transaction (NULL = no paid end yet, or paid before this migration).
ALTER TABLE trips ADD COLUMN IF NOT EXISTS receipt_number text;
-- trips.taximeter_line: true when the taximeter split was shown from accept (CountryRules.moveraCredit.taximeterLine ON
-- and a Movera discount on the fare at accept); once true it stays to the end (NULL = never shown).
ALTER TABLE trips ADD COLUMN IF NOT EXISTS taximeter_line boolean;
-- trips.taximeter_keyed_minor: the fixed price the driver keyed at boarding (Taximeter.keyedPrice; a later fare = re-key).
ALTER TABLE trips ADD COLUMN IF NOT EXISTS taximeter_keyed_minor bigint;
-- Never one number twice.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS trips_receipt_number_once ON trips (receipt_number) WHERE receipt_number IS NOT NULL;

-- undo: (receipt numbers already printed on receipts stay valid on paper; only run before any was given)
-- DROP INDEX CONCURRENTLY IF EXISTS trips_receipt_number_once;
-- ALTER TABLE trips DROP COLUMN IF EXISTS taximeter_keyed_minor;
-- ALTER TABLE trips DROP COLUMN IF EXISTS taximeter_line;
-- ALTER TABLE trips DROP COLUMN IF EXISTS receipt_number;
-- DROP TABLE IF EXISTS receipt_sequences;
