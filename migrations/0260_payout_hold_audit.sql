-- movera: no-transaction
-- "Which companies did this driver leave with money earned there" is read from the audit lines of the payout hold
-- (src/payments/companyStop.ts, leavingsOf), for every payout the card job looks at. Without an index each of those reads
-- went through the whole audit, which only grows. Few lines are in this index: payout holds only. Built CONCURRENTLY
-- (the admin goes on writing its audit). A build that was stopped halfway leaves an INVALID index of this name, so it is
-- dropped first. That never meets the finished index of a recorded step: a recorded step is not run again.
DROP INDEX CONCURRENTLY IF EXISTS admin_audit_payout_hold;
CREATE INDEX CONCURRENTLY IF NOT EXISTS admin_audit_payout_hold ON admin_audit (target_id, at) WHERE action = 'payout.hold';

-- undo:
-- DROP INDEX CONCURRENTLY IF EXISTS admin_audit_payout_hold;
