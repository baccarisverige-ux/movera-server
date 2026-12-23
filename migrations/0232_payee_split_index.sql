-- movera: no-transaction
-- L-COMPANY-PAY release 1b (supervisor NO on #486, point 1): one weekly payout per driver, period, currency AND payee,
-- so the week of a company member is split into his own payout and the company's. Release 1a (0230) is live first: its
-- code names no index in ON CONFLICT, so it runs on this database too (company_payee_split.test.ts). The older index
-- is dropped here, in the second release, never in the same one that adds the columns (Rule: never remove in one step).
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS payouts_weekly_once_payee ON payouts (driver_id, period_start, currency, (coalesce(payee_fleet_id, ''))) WHERE source = 'weekly';
DROP INDEX CONCURRENTLY IF EXISTS payouts_weekly_once;

-- Going back to 1a: a split week has two weekly payouts for one period, so they are first marked source 'manual'
-- (their money and entries stay as they are); then the older index can be made again.
-- undo:
-- UPDATE payouts SET source = 'manual' WHERE payee_split AND source = 'weekly';
-- CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS payouts_weekly_once ON payouts (driver_id, period_start, currency) WHERE source = 'weekly';
-- DROP INDEX CONCURRENTLY IF EXISTS payouts_weekly_once_payee;
