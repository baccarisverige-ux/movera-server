-- L-COMPANY-PAY release 1b (L NO on e9002b8f, 1): a correction on a member's mixed pay-in-car ride (cash AND a wallet
-- or card part) is split like the ride: its cash share of the gross is the driver's own, the rest the company's, the
-- same before and after the weekly closing (the ride line keeps gross and cash when the closing splits it). L's ride:
-- 244,00 (194,00 cash), 40,00 taken back: own -31,80, company -8,20. Only the stamp function changes (no table, no data).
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
        -- 0233 (L NO on e9002b8f): a mixed ride (cash AND a wallet or card part, of a member): the correction is split
        -- like the ride, by its cash share of the gross (his own) and the rest (the company's). The ride line keeps
        -- gross and cash after the closing split, so the same split holds before and after closing.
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

-- Going back: 0230's function (a correction copies the ride entry's stamp whole).
-- undo:
-- CREATE OR REPLACE FUNCTION earnings_entries_payee_stamp() RETURNS trigger LANGUAGE plpgsql AS $$
-- DECLARE
--   ride_fleet text;
--   ride_stamped boolean;
--   ride_payee text;
-- BEGIN
--   IF NEW.payee_stamped THEN
--     RETURN NEW; -- the writer stamped it (a part of an entry keeps the entry's stamp)
--   END IF;
--   IF NEW.trip_id IS NOT NULL THEN
--     SELECT e.earned_fleet_id, e.payee_stamped, e.payee_fleet_id INTO ride_fleet, ride_stamped, ride_payee FROM earnings_entries e
--      WHERE e.trip_id = NEW.trip_id AND e.driver_id = NEW.driver_id
--      -- The ride's own line (trip; fee_share for a cancelled ride) first: the finish writes it, pickup pay and bonus in
--      -- one moment with random-letter ids, so the first by time or id is chance (L on 84282215).
--      ORDER BY (e.kind IN ('trip', 'fee_share')) DESC, e.at, e.entry_id LIMIT 1;
--     IF FOUND AND NOT ride_stamped THEN
--       RETURN NEW; -- a ride from before this step: its later lines stay unstamped too (today's way)
--     END IF;
--     IF FOUND AND (NEW.kind = 'adjustment' OR NEW.amount_minor < 0) THEN
--       -- Contract 0.18.255: a correction (a hand fix on the ride, a refund taken back, a lost dispute: an adjustment or a
--       -- line below zero) takes the ride entry's stamp: his own cash ride stays his own, a company ride the company's.
--       -- New money on the ride (a tip, Movera's bonus, pickup pay) keeps the rule below, with the ride's company.
--       NEW.earned_fleet_id := ride_fleet;
--       NEW.payee_fleet_id := ride_payee;
--       NEW.payee_stamped := true;
--       RETURN NEW;
--     END IF;
--   END IF;
--   IF NOT FOUND OR NEW.trip_id IS NULL THEN
--     SELECT d.fleet_id INTO ride_fleet FROM drivers d
--      WHERE d.driver_id = NEW.driver_id AND d.fleet_id IS NOT NULL
--        AND NOT EXISTS (SELECT 1 FROM fleets f WHERE f.fleet_id = d.fleet_id AND f.owner_driver_id = d.driver_id);
--   END IF;
--   NEW.earned_fleet_id := ride_fleet;
--   -- The cash in his hand and the debt from it are his own; what Movera holds or owes beyond it is the company's.
--   NEW.payee_fleet_id := ride_fleet;
--   IF NEW.kind = 'paid_to_movera' THEN
--     NEW.payee_fleet_id := NULL; -- his payment of his own debt
--   ELSIF coalesce(NEW.cash_minor, 0) > 0 THEN
--     IF ride_fleet IS NOT NULL AND NEW.gross_minor IS NOT NULL AND NEW.gross_minor > NEW.cash_minor THEN
--       -- Cash AND a wallet (or card) part: his own share is the fee on the cash part (pro rata of the fee), as a debt;
--       -- the company's is the rest of the entry's net.
--       NEW.own_net_minor := -round(coalesce(NEW.commission_minor, 0)::numeric * NEW.cash_minor / NEW.gross_minor)::bigint;
--     ELSIF NEW.amount_minor <= NEW.cash_minor THEN
--       NEW.payee_fleet_id := NULL; -- all of it in his hand: his own, with the debt from it
--     END IF;
--   END IF;
--   NEW.payee_stamped := true;
--   RETURN NEW;
-- END $$;
