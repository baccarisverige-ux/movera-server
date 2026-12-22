import { sql } from "kysely";
import { audit } from "../admin/audit.js";
import type { Db, Executor, Trx } from "../db/db.js";
import { STRIPE_MINIMUM_MINOR, chargeable } from "./stripe.js";
import "./cardSchema.js";

/**
 * Owner 2026-12-22: a card debt under Stripe's smallest charge (stripe.ts STRIPE_MINIMUM_MINOR) is DROPPED, Movera carries
 * it: no try, no message, the rider owes nothing. Also a rest that becomes that small after a part payment or a refund.
 * It is written off (status written_off, by 'system:under_minimum', audited once), so it stays visible in Admin › Payments
 * › Card money. The driver's money is never read or written here. A leaf file (imports no other card debt file).
 * A disputed debt waits for its admin. A charge still out that Stripe answers paid later still pays the debt
 * (recordDebtTry), and what it took above the rest goes back to the card.
 */
export const UNDER_MINIMUM_BY = "system:under_minimum";

/** The debt, if it is open and too small to charge, written off in the caller's transaction. True when it was. */
export async function dropSmallDebt(trx: Trx, debtId: string, now: Date): Promise<boolean> {
  const d = await trx.selectFrom("rider_card_debts as d").leftJoin("trips as t", "t.trip_id", "d.trip_id").select(["d.debt_id", "d.trip_id", "d.rider_id", "d.amount_minor", "d.currency", "t.zone_id"]).where("d.debt_id", "=", debtId).where("d.status", "in", ["open", "next_payment"]).forUpdate("d").executeTakeFirst();
  if (!d || chargeable(d.amount_minor, d.currency)) return false;
  await trx.updateTable("rider_card_debts").set({ status: "written_off", written_off_at: now, written_off_by: UNDER_MINIMUM_BY, next_retry_at: null, paid_by: null }).where("debt_id", "=", debtId).execute();
  await audit(trx, { adminId: null, action: "card_debt.write_off", targetType: "trip", targetId: d.trip_id, zoneId: d.zone_id ?? null, detail: { debtId, riderId: d.rider_id, amountMinor: Number(d.amount_minor), currency: d.currency, reason: "under_minimum" }, at: now });
  return true;
}

/** The card job, before any try: small debts made before this rule, or left by a stopped run. Returns how many it dropped. */
export async function dropSmallDebts(db: Db, now: Date, limit = 500): Promise<number> {
  const rows = await smallDebts(db, limit);
  let dropped = 0;
  for (const id of rows) if (await db.transaction().execute((trx) => dropSmallDebt(trx, id, now))) dropped++;
  return dropped;
}
async function smallDebts(ex: Executor, limit: number): Promise<string[]> {
  const small = sql.join(Object.entries(STRIPE_MINIMUM_MINOR).map(([currency, min]) => sql`(currency = ${currency} AND amount_minor < ${min})`), sql` OR `);
  return (await sql<{ debt_id: string }>`SELECT debt_id FROM rider_card_debts WHERE status IN ('open', 'next_payment') AND (${small}) ORDER BY created_at LIMIT ${limit}`.execute(ex)).rows.map((r) => r.debt_id);
}
