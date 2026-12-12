import { sql } from "kysely";
import type { Trx } from "../db/db.js";
import { releaseHold } from "./holds.js";
import { eraseSlots } from "./slots.js";

/**
 * v0.18.213 draft (contract.json#promotions.deletion; Fable fix "smaller"): a rider's enrolments and holds go with the
 * account. An open hold is released first (its amount goes back to the budget). A counted discount and a voucher
 * redemption (a wallet credit) are money records: they stay with their amount and the rider id cleared (anonymised).
 * Called from src/accounts/deletion.ts eraseOne at b2, inside its transaction.
 */
export async function erasePromotionRows(trx: Trx, riderId: string, now: Date): Promise<Record<string, number>> {
  const open = await sql<{ quote_id: string }>`SELECT quote_id FROM promotion_holds WHERE rider_id = ${riderId} AND state = 'held'`.execute(trx);
  for (const { quote_id } of open.rows) await releaseHold(trx, { quoteId: quote_id }, "account_erased", now);
  const n = async (q: ReturnType<typeof sql>) => Number((await q.execute(trx)).numAffectedRows ?? 0n);
  return {
    promotion_rider_slots: await eraseSlots(trx, riderId, now),
    promotion_enrolments: await n(sql`DELETE FROM promotion_enrolments WHERE rider_id = ${riderId}`),
    voucher_redemptions_kept: await n(sql`UPDATE voucher_redemptions SET rider_id = NULL WHERE rider_id = ${riderId}`),
    promotion_holds: await n(sql`DELETE FROM promotion_holds WHERE rider_id = ${riderId} AND state <> 'counted'`),
    promotion_holds_kept: await n(sql`UPDATE promotion_holds SET rider_id = NULL WHERE rider_id = ${riderId} AND state = 'counted'`),
  };
}
