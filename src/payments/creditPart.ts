import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { isCardMethod } from "./cardZone.js";
import { paidByRider } from "./cardPays.js";

/**
 * Owner 2026-12-15 ("A refund of a ride paid with credit goes back to credit"), payment audit finding 9: the part of a
 * refund that was paid with Movera credit goes back to her credit, with no other choice. Real money goes back first
 * (Fable 1, 2026-12-22), so never more real money goes out than came in.
 */
type Paid = Parameters<typeof paidByRider>[0];
const creditUsed = (trip: Paid): number => Math.min(Number(trip.wallet_applied_minor ?? 0), paidByRider(trip));

/** Movera credit paid all she paid for the ride. `neverCame` = its card part that never came in (never charged, or written off). */
export const paidOnlyWithCredit = (trip: Paid, neverCame: number): boolean => creditUsed(trip) > 0 && paidByRider(trip) - neverCame <= creditUsed(trip);

/**
 * Of `rest` (a refund less its card part): how much goes back to her credit. Counted over all the ride's refunds together,
 * so never more than the credit used on the ride less what went back before. Call it before this refund's rows are written.
 */
export async function creditPartOf(ex: Executor, trip: TripRow, rest: number): Promise<number> {
  // L-REFUND-SAME-METHOD H1: Movera credit that later paid this ride's card debt (wallet entry card_debt_paid, the debt
  // closed with no card payment) was paid with credit too, so it goes back as credit, never as Swish or bank money.
  const debtPaid = await ex.selectFrom("wallet_entries").select(sql<string>`coalesce(-sum(amount_minor), 0)`.as("n")).where("trip_id", "=", trip.trip_id).where("kind", "=", "card_debt_paid").executeTakeFirst();
  const used = Math.min(creditUsed(trip) + Math.max(0, Number(debtPaid?.n ?? 0)), paidByRider(trip));
  if (rest <= 0 || used <= 0) return 0;
  // Fable money check 2026-12-29 fault 5 (contract.json#cardPayments.refundRealMoneyCap): on a card ride the card's
  // real money is what goes back first (its part is capped in cardRefund.ts), so only what went back to her credit before
  // counts here; a failed card refund handed to her (Swish, bank) is card money, never credit.
  const card = isCardMethod(trip.payment_method);
  const before = await ex.selectFrom("refunds").select(sql<string>`coalesce(sum(amount_minor), 0)`.as("n")).where("trip_id", "=", trip.trip_id).where("status", "=", "done").where(card ? sql<boolean>`destination = 'wallet'` : sql<boolean>`destination IS DISTINCT FROM 'card'`).executeTakeFirstOrThrow();
  const otherMoney = card ? 0 : paidByRider(trip) - used;
  const back = (refunded: number) => Math.min(used, Math.max(0, refunded - otherMoney));
  return back(Number(before.n) + rest) - back(Number(before.n));
}
