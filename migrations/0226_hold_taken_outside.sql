-- L-HOLD-CANCEL-REFUSED-RELEASED (supervisor NO on #478, 2026-12-23): a hold in the release queue that Stripe refused to
-- cancel because it was already taken (captured by hand in the dashboard) leaves the queue as taken_outside: one alert,
-- no more tries, counted nowhere. Additive: the four old values stay. NOT VALID first, then VALIDATE: no long lock.
ALTER TABLE trip_card_holds DROP CONSTRAINT IF EXISTS trip_card_holds_status_check;
ALTER TABLE trip_card_holds ADD CONSTRAINT trip_card_holds_status_check CHECK (status IN ('held', 'to_release', 'captured', 'released', 'taken_outside')) NOT VALID;
ALTER TABLE trip_card_holds VALIDATE CONSTRAINT trip_card_holds_status_check;

-- Going back needs no undo: the old code runs with this step. The lines below only work while no row is taken_outside.
-- undo:
-- ALTER TABLE trip_card_holds DROP CONSTRAINT IF EXISTS trip_card_holds_status_check;
-- ALTER TABLE trip_card_holds ADD CONSTRAINT trip_card_holds_status_check CHECK (status IN ('held', 'to_release', 'captured', 'released')) NOT VALID;
-- ALTER TABLE trip_card_holds VALIDATE CONSTRAINT trip_card_holds_status_check;
