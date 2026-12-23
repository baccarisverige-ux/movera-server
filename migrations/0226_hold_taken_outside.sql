-- L-HOLD-CANCEL-REFUSED-RELEASED (supervisor NO on #478, 2026-12-23): a hold in the release queue that Stripe refused to
-- cancel because it was already taken (captured by hand in the dashboard) leaves the queue as taken_outside: one alert,
-- no more tries, counted nowhere. Additive: the four old values stay.
ALTER TABLE trip_card_holds DROP CONSTRAINT IF EXISTS trip_card_holds_status_check;
ALTER TABLE trip_card_holds ADD CONSTRAINT trip_card_holds_status_check CHECK (status IN ('held', 'to_release', 'captured', 'released', 'taken_outside'));

-- undo (only once no row is taken_outside):
-- ALTER TABLE trip_card_holds DROP CONSTRAINT IF EXISTS trip_card_holds_status_check;
-- ALTER TABLE trip_card_holds ADD CONSTRAINT trip_card_holds_status_check CHECK (status IN ('held', 'to_release', 'captured', 'released'));
