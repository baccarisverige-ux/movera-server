-- movera: no-transaction
-- v0.18.229 P2 step K2a (contract.json#appPaymentMethods; owner order 2026-12-16): trips.payment_method also takes
-- klarna, revolut_pay and link (only widened, like 0172 for google_pay). Nothing is served or bookable in this release:
-- every method is behind its country switch (default OFF) and the server's readiness (all false), so no row gets them
-- until a later release.
-- Rule 46 (Fable fix, merge supervisor find 2026-12-17): no-transaction, so DROP and ADD … NOT VALID each take their
-- short lock on the live trips table (under the migration lock_timeout) and commit at once; VALIDATE then scans trips
-- without blocking reads or writes. A start that stopped half-way runs the whole file again, and every statement is safe
-- twice: DROP … IF EXISTS removes whatever check is there (old or new), so the ADD that follows never meets an existing
-- constraint of that name, and VALIDATE of a valid constraint does nothing. Between the DROP and the ADD the table has no
-- method check for a moment; the server checks the method before any insert or update of it, so no bad row is written.
ALTER TABLE trips DROP CONSTRAINT IF EXISTS trips_payment_method_check;
ALTER TABLE trips ADD CONSTRAINT trips_payment_method_check CHECK (payment_method IN ('card', 'apple_pay', 'google_pay', 'cash', 'wallet', 'klarna', 'revolut_pay', 'link')) NOT VALID;
ALTER TABLE trips VALIDATE CONSTRAINT trips_payment_method_check;

-- undo:
-- ALTER TABLE trips DROP CONSTRAINT IF EXISTS trips_payment_method_check;
-- ALTER TABLE trips ADD CONSTRAINT trips_payment_method_check CHECK (payment_method IN ('card', 'apple_pay', 'google_pay', 'cash', 'wallet')) NOT VALID;
-- ALTER TABLE trips VALIDATE CONSTRAINT trips_payment_method_check;
