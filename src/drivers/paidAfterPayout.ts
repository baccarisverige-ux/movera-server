import { sql } from "kysely";

// L-ADMIN-CLI-CYCLE: a leaf file (imports neither drivers/owes.ts nor admin/driversOwing.ts), so the import cycle
// between those two cannot leave PAID_AFTER_PAYOUT uninitialised when the admin CLI starts.

/**
 * J8b: "Driver paid Movera" money LINKED to payout `p` after it was made (driversOwing.ts), which is not in its amount:
 * his paid_to_movera entries of the payout less the payout's own paid_to_movera line (money that was already unlinked
 * when the row was made is inside Payout.amount and must not be counted a second time).
 */
export const PAID_AFTER_PAYOUT = sql<string>`(coalesce((SELECT sum(x.amount_minor) FROM earnings_entries x WHERE x.payout_id = p.payout_id AND x.kind = 'paid_to_movera'), 0)
  - coalesce((SELECT sum((l->>'amountMinor')::bigint) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.lines) = 'array' THEN p.lines ELSE '[]'::jsonb END) l WHERE l->>'code' = 'paid_to_movera'), 0))`;

/**
 * Owner 2026-12-29 (fault 6, contract.json#debtModel.driverOwes.netting): a payout row `p` that is open, above 0 and the
 * driver's own money (not a company's): it is set against what he owes, never above it.
 */
export const OPEN_PLUS_OWN = sql<boolean>`(p.amount_minor > 0 AND p.status IN ('pending', 'pending_approval') AND p.payee_fleet_id IS NULL)`;
