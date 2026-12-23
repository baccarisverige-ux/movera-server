-- L-COMPANY-PAY + L-COMPANY-MIXED-WEEK, release 1a (owner 2026-10-29 "We just send payout to owner fleet"; supervisor NO
-- on #486 and the leading session 2026-12-23 08:53): every NEW earnings entry is stamped, when it is written, with the
-- company the driver drove for at that moment (earned_fleet_id: a member who is not its owner) and with its payee:
--   ALL money Movera holds or owes for a member's time is the company's (card rides, the wallet part and a card tip of a
--   pay-in-car ride, a pay rise, a bonus, a hand entry). The driver's own is only the cash in his hand and the debt from
--   it (an entry whose amount does not exceed the cash he holds, and his payment to Movera), and what comes from before
--   the joining or after the leaving.
-- A later line of a ride (refund, tip, lost dispute) takes the ride's company (the ride's own line: trip, or fee_share).
-- Entries written before this step stay unstamped (payee_stamped false) and keep today's way. Release 1a only stamps:
-- payouts are not split yet, and payouts_weekly_once STAYS (the older server names it in ON CONFLICT). Release 1b, later,
-- changes the index and turns the split on. Columns are added without a rewrite (nullable, or a constant default).
ALTER TABLE earnings_entries ADD COLUMN IF NOT EXISTS earned_fleet_id text;
ALTER TABLE earnings_entries ADD COLUMN IF NOT EXISTS payee_fleet_id text;
ALTER TABLE earnings_entries ADD COLUMN IF NOT EXISTS payee_stamped boolean NOT NULL DEFAULT false;
-- A member's pay-in-car ride with a wallet part (one row per ride: earnings_once_per_trip): the driver's own net share
-- of the entry (minus the fee on the cash in his hand: his debt); the rest of its net (amount - cash) is the company's.
-- NULL = the whole entry follows payee_fleet_id.
ALTER TABLE earnings_entries ADD COLUMN IF NOT EXISTS own_net_minor bigint;
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS payee_fleet_id text;
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS payee_split boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION earnings_entries_payee_stamp() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ride_fleet text;
  ride_stamped boolean;
  ride_payee text;
  ride_cash bigint;
  ride_gross bigint;
BEGIN
  IF NEW.payee_stamped THEN
    RETURN NEW; -- the writer stamped it (a part of an entry keeps the entry's stamp)
  END IF;
  IF NEW.trip_id IS NOT NULL THEN
    SELECT e.earned_fleet_id, e.payee_stamped, e.payee_fleet_id, CASE WHEN e.kind = 'trip' THEN e.cash_minor END, CASE WHEN e.kind = 'trip' THEN e.gross_minor END
      INTO ride_fleet, ride_stamped, ride_payee, ride_cash, ride_gross FROM earnings_entries e
     WHERE e.trip_id = NEW.trip_id AND e.driver_id = NEW.driver_id
     -- The ride's own line (trip; fee_share for a cancelled ride) first: the finish writes it, pickup pay and bonus in
     -- one moment with random-letter ids, so the first by time or id is chance (L on 84282215).
     ORDER BY (e.kind IN ('trip', 'fee_share')) DESC, e.at, e.entry_id LIMIT 1;
    IF FOUND AND NOT ride_stamped THEN
      RETURN NEW; -- a ride from before this step: its later lines stay unstamped too (today's way)
    END IF;
    IF FOUND AND (NEW.kind = 'adjustment' OR NEW.amount_minor < 0) THEN
      -- Contract 0.18.255: a correction (a hand fix on the ride, a refund taken back, a lost dispute: an adjustment or a
      -- line below zero) takes the ride entry's stamp: his own cash ride stays his own, a company ride the company's.
      -- New money on the ride (a tip, Movera's bonus, pickup pay) keeps the rule below, with the ride's company.
      NEW.earned_fleet_id := ride_fleet;
      NEW.payee_fleet_id := ride_payee;
      IF ride_fleet IS NOT NULL AND coalesce(ride_cash, 0) > 0 AND ride_gross > ride_cash THEN
        -- L-COMPANY-PAY-MIXED-CORRECTION: on a member's mixed ride (cash AND a wallet or card part) the correction is
        -- split like the ride: its cash share of the gross is his own (own_net_minor), the rest the company's. The ride
        -- line keeps gross and cash when a later closing splits it, so the split is the same before and after closing.
        -- L's ride 244,00 (194,00 cash), 40,00 taken back: own -31,80, company -8,20.
        NEW.payee_fleet_id := ride_fleet;
        NEW.own_net_minor := round(NEW.amount_minor::numeric * ride_cash / ride_gross)::bigint;
      END IF;
      NEW.payee_stamped := true;
      RETURN NEW;
    END IF;
  END IF;
  IF NOT FOUND OR NEW.trip_id IS NULL THEN
    SELECT d.fleet_id INTO ride_fleet FROM drivers d
     WHERE d.driver_id = NEW.driver_id AND d.fleet_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM fleets f WHERE f.fleet_id = d.fleet_id AND f.owner_driver_id = d.driver_id);
  END IF;
  NEW.earned_fleet_id := ride_fleet;
  -- The cash in his hand and the debt from it are his own; what Movera holds or owes beyond it is the company's.
  NEW.payee_fleet_id := ride_fleet;
  IF NEW.kind = 'paid_to_movera' THEN
    NEW.payee_fleet_id := NULL; -- his payment of his own debt
  ELSIF coalesce(NEW.cash_minor, 0) > 0 THEN
    IF ride_fleet IS NOT NULL AND NEW.gross_minor IS NOT NULL AND NEW.gross_minor > NEW.cash_minor THEN
      -- Cash AND a wallet (or card) part: his own share is the fee on the cash part (pro rata of the fee), as a debt;
      -- the company's is the rest of the entry's net.
      NEW.own_net_minor := -round(coalesce(NEW.commission_minor, 0)::numeric * NEW.cash_minor / NEW.gross_minor)::bigint;
    ELSIF NEW.amount_minor <= NEW.cash_minor THEN
      NEW.payee_fleet_id := NULL; -- all of it in his hand: his own, with the debt from it
    END IF;
  END IF;
  NEW.payee_stamped := true;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS earnings_entries_payee_stamp ON earnings_entries;
CREATE TRIGGER earnings_entries_payee_stamp BEFORE INSERT ON earnings_entries FOR EACH ROW EXECUTE FUNCTION earnings_entries_payee_stamp();

-- Going back: the older code runs with this step (it never names these columns, and its index stays).
-- undo:
-- DROP TRIGGER IF EXISTS earnings_entries_payee_stamp ON earnings_entries;
-- DROP FUNCTION IF EXISTS earnings_entries_payee_stamp();
-- ALTER TABLE payouts DROP COLUMN IF EXISTS payee_split;
-- ALTER TABLE payouts DROP COLUMN IF EXISTS payee_fleet_id;
-- ALTER TABLE earnings_entries DROP COLUMN IF EXISTS own_net_minor;
-- ALTER TABLE earnings_entries DROP COLUMN IF EXISTS payee_stamped;
-- ALTER TABLE earnings_entries DROP COLUMN IF EXISTS payee_fleet_id;
-- ALTER TABLE earnings_entries DROP COLUMN IF EXISTS earned_fleet_id;
