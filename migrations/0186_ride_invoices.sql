-- RIDE INVOICES (fix-plan step 10, step 2B; owner 2026-12-16: a simple receipt for every ride and an invoice on request,
-- the seller = the driver's fleet; Fable's VAT rulings 2026-12-16; contract v0.18.226, contract.json#sellerDetails.invoice).
-- Additive only, new tables only. Number 0186 is P1b's (P1 0178-0184).

-- One seller snapshot per paid or fee end, written in the ending transaction and never rewritten (kept for the
-- invoice retention years of the country, a setting). seller_type: fleet (invoices possible), movera (a fee Movera
-- keeps: receipt only), none (a driver in no fleet: no invoice).
CREATE TABLE IF NOT EXISTS trip_seller_snapshots (
  trip_id          text PRIMARY KEY REFERENCES trips (trip_id),
  seller_type      text NOT NULL CHECK (seller_type IN ('fleet', 'movera', 'none')),
  seller_id        text,
  seller           jsonb,
  vehicle          jsonb,
  category_label   text,
  route            jsonb NOT NULL,
  distance_meters  integer,
  duration_seconds integer,
  recipient        jsonb NOT NULL,
  lines            jsonb NOT NULL,
  -- Owner 2026-12-16: the pickup happened (boarded_at, else started_at): only then can there be an invoice.
  picked_up        boolean NOT NULL DEFAULT false,
  fee              jsonb,
  payment          jsonb NOT NULL,
  currency         char(3) NOT NULL,
  country          char(2) NOT NULL,
  ride_day         date NOT NULL,
  created_at       timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS trip_seller_snapshots_seller_day ON trip_seller_snapshots (seller_id, ride_day);

-- The invoice settings of a country (sellerDetails.invoice.settings): every value unset (NULL / {}) at the start.
CREATE TABLE IF NOT EXISTS invoice_settings (
  country                  char(2) PRIMARY KEY,
  vat_rate_pct             numeric(5, 2),
  line_rules               jsonb NOT NULL DEFAULT '{}',
  exempt_text              jsonb,
  on_behalf_on             boolean NOT NULL DEFAULT false,
  on_behalf_text           jsonb,
  invoice_retention_years  integer,
  platform_retention_years integer,
  version                  integer NOT NULL DEFAULT 0,
  updated_at               timestamptz,
  updated_by               text
);

-- Each seller's own running number series (sellerDetails.invoice.number): one row per seller, locked while a number
-- is taken, so numbers are unique and without gaps. The prefix is fixed at the seller's first invoice.
-- The fallback prefix of a seller without a fleet code (F + a number from here; Fable 2B M3).
CREATE SEQUENCE IF NOT EXISTS seller_invoice_prefix_seq;

CREATE TABLE IF NOT EXISTS seller_invoice_sequences (
  seller_id   text PRIMARY KEY,
  prefix      text NOT NULL UNIQUE,
  last_number integer NOT NULL
);

-- The invoice, made on the first request and never rewritten; data = the RideInvoice as computed then.
CREATE TABLE IF NOT EXISTS ride_invoices (
  invoice_id  text PRIMARY KEY,
  trip_id     text NOT NULL UNIQUE REFERENCES trips (trip_id),
  seller_id   text NOT NULL,
  number      text NOT NULL UNIQUE,
  issued_at   timestamptz NOT NULL,
  data        jsonb NOT NULL,
  created_by  text NOT NULL
);

-- A credit note per refund done after its invoice (sellerDetails.invoice.creditNotes), numbered in the same series.
CREATE TABLE IF NOT EXISTS ride_credit_notes (
  credit_note_id text PRIMARY KEY,
  invoice_id     text NOT NULL REFERENCES ride_invoices (invoice_id),
  refund_id      text NOT NULL UNIQUE,
  number         text NOT NULL UNIQUE,
  issued_at      timestamptz NOT NULL,
  data           jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS ride_credit_notes_invoice ON ride_credit_notes (invoice_id);

-- undo:
-- DROP TABLE IF EXISTS ride_credit_notes;
-- DROP TABLE IF EXISTS ride_invoices;
-- DROP TABLE IF EXISTS seller_invoice_sequences;
-- DROP SEQUENCE IF EXISTS seller_invoice_prefix_seq;
-- DROP TABLE IF EXISTS invoice_settings;
-- DROP TABLE IF EXISTS trip_seller_snapshots;
