-- v0.18.229 P2 step K2a (contract.json#appPaymentMethods; owner order 2026-12-16): trips.payment_method also takes
-- klarna, revolut_pay and link (only widened, like 0172 for google_pay). Nothing is served or bookable in this release:
-- every method is behind its country switch (default OFF) and the server's readiness (all false), so no row gets them
-- until a later release. Rule 46: NOT VALID then VALIDATE (light lock); every stored row already passes.
ALTER TABLE trips DROP CONSTRAINT IF EXISTS trips_payment_method_check;
ALTER TABLE trips ADD CONSTRAINT trips_payment_method_check CHECK (payment_method IN ('card', 'apple_pay', 'google_pay', 'cash', 'wallet', 'klarna', 'revolut_pay', 'link')) NOT VALID;
ALTER TABLE trips VALIDATE CONSTRAINT trips_payment_method_check;

-- undo:
-- ALTER TABLE trips DROP CONSTRAINT IF EXISTS trips_payment_method_check;
-- ALTER TABLE trips ADD CONSTRAINT trips_payment_method_check CHECK (payment_method IN ('card', 'apple_pay', 'google_pay', 'cash', 'wallet')) NOT VALID;
-- ALTER TABLE trips VALIDATE CONSTRAINT trips_payment_method_check;
