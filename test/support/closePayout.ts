import type { Principal } from "../../src/auth/guard.js";
import { driverPaidMovera } from "../../src/admin/driversOwing.js";
import { listPayouts, markPayoutPaid } from "../../src/admin/payouts.js";
import { owedByDriver, PAID_AFTER_PAYOUT } from "../../src/drivers/owes.js";
import type { Db } from "../../src/db/db.js";

/**
 * Closes a payout by hand the way the admin page does since v0.18.343 (contract.json#payoutSummary.markPaidBelowZero):
 * a payout of 0 or above with Mark as paid; one below 0 with "Driver paid Movera" for its rest (it is then closed as
 * paid in the same step, its summary frozen). Throws when the payout did not end paid.
 */
export async function closePayoutByHand(db: Db, who: Principal, payoutId: string, at: Date, body: { note?: string; reason?: string; confirmBankHold?: boolean } = {}) {
  const p = await db.selectFrom("payouts as p").select(["p.driver_id", "p.amount_minor", "p.currency", PAID_AFTER_PAYOUT.as("linked")]).where("p.payout_id", "=", payoutId).executeTakeFirstOrThrow();
  if (Number(p.amount_minor) >= 0) return db.transaction().execute((trx) => markPayoutPaid(trx, who, payoutId, body, at));
  const rest = -Number(p.amount_minor) - Number(p.linked ?? 0);
  const owed = (await owedByDriver(db, [p.driver_id], p.currency)).get(p.driver_id) ?? 0;
  await db.transaction().execute((trx) => driverPaidMovera(trx, who, p.driver_id, { expectedOwed: { amountMinor: owed, currency: p.currency }, amount: { amountMinor: rest, currency: p.currency }, reason: body.reason ?? "Paid by Swish" }, at));
  const after = await db.selectFrom("payouts").select("status").where("payout_id", "=", payoutId).executeTakeFirstOrThrow();
  if (after.status !== "paid") throw new Error(`payout ${payoutId} is ${after.status}, not paid`);
  return (await listPayouts(db, who, { limit: 50, driverId: p.driver_id })).items.find((x) => x.payoutId === payoutId)!;
}
