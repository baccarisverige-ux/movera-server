-- movera: no-transaction
-- L-COMPANY-PAY + L-COMPANY-MIXED-WEEK, release 1 (owner 2026-10-29 "We just send payout to owner fleet"; L 2026-12-23):
-- every NEW earnings entry is stamped with its payee (card-ride money only; see the function) at the moment it is written: the company when the driver is a member
-- and not its owner, else nobody (the driver's own). A correction of a ride takes the stamp of that ride's first entry.
-- Entries written before this step stay unstamped (payee_stamped false) and keep today's way; they are stamped later only
-- by hand, after a count. Payouts made from stamped entries are split per payee (payee_split true). Nothing is sent to a
-- company in this release. Columns are added without a rewrite (nullable, or a constant default).
ALTER TABLE earnings_entries ADD COLUMN IF NOT EXISTS payee_fleet_id text;
ALTER TABLE earnings_entries ADD COLUMN IF NOT EXISTS payee_stamped boolean NOT NULL DEFAULT false;
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS payee_fleet_id text;
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS payee_split boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION earnings_entries_payee_stamp() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  first_fleet text;
  first_stamped boolean;
BEGIN
  IF NEW.payee_stamped THEN
    RETURN NEW; -- the writer stamped it (a part of an entry keeps the entry's payee)
  END IF;
  -- 0.18.254 companyPay: only card-ride money is the company's. A pay-in-car ride (the driver holds the cash) and a
  -- payment to Movera are the driver's own: his debt stays his (owes limit per driver, Q40).
  IF coalesce(NEW.cash_minor, 0) > 0 OR NEW.kind = 'paid_to_movera' THEN
    NEW.payee_fleet_id := NULL;
    NEW.payee_stamped := true;
    RETURN NEW;
  END IF;
  IF NEW.trip_id IS NOT NULL THEN
    SELECT e.payee_fleet_id, e.payee_stamped INTO first_fleet, first_stamped FROM earnings_entries e
     WHERE e.trip_id = NEW.trip_id AND e.driver_id = NEW.driver_id ORDER BY e.at, e.entry_id LIMIT 1;
    IF FOUND THEN
      NEW.payee_fleet_id := first_fleet;
      NEW.payee_stamped := first_stamped; -- a ride from before this step stays unstamped, as its first entry
      RETURN NEW;
    END IF;
  END IF;
  SELECT d.fleet_id INTO first_fleet FROM drivers d
   WHERE d.driver_id = NEW.driver_id AND d.fleet_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM fleets f WHERE f.fleet_id = d.fleet_id AND f.owner_driver_id = d.driver_id);
  NEW.payee_fleet_id := first_fleet;
  NEW.payee_stamped := true;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS earnings_entries_payee_stamp ON earnings_entries;
CREATE TRIGGER earnings_entries_payee_stamp BEFORE INSERT ON earnings_entries FOR EACH ROW EXECUTE FUNCTION earnings_entries_payee_stamp();

-- One weekly payout per driver, period, currency AND payee (own and company in the week of joining are two payouts).
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS payouts_weekly_once_payee ON payouts (driver_id, period_start, currency, (coalesce(payee_fleet_id, ''))) WHERE source = 'weekly';
-- The old one would refuse the second payout of the week. Code before this step names it in ON CONFLICT: a roll back of
-- the code needs the undo below first.
DROP INDEX CONCURRENTLY IF EXISTS payouts_weekly_once;

-- The undo works while no week has two weekly payouts for one driver and currency.
-- undo:
-- CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS payouts_weekly_once ON payouts (driver_id, period_start, currency) WHERE source = 'weekly';
-- DROP INDEX CONCURRENTLY IF EXISTS payouts_weekly_once_payee;
-- DROP TRIGGER IF EXISTS earnings_entries_payee_stamp ON earnings_entries;
-- DROP FUNCTION IF EXISTS earnings_entries_payee_stamp();
-- ALTER TABLE payouts DROP COLUMN IF EXISTS payee_split;
-- ALTER TABLE payouts DROP COLUMN IF EXISTS payee_fleet_id;
-- ALTER TABLE earnings_entries DROP COLUMN IF EXISTS payee_stamped;
-- ALTER TABLE earnings_entries DROP COLUMN IF EXISTS payee_fleet_id;
