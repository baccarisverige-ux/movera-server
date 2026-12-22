import type { Executor } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import type { Money } from "../rules/money.js";
import { cardPays, noHoldFrom, settlesWithoutHold } from "./cardPays.js";
import { cardPiecesOf } from "./cardRefund.js";
import { isCardMethod } from "./cardZone.js";
import { chargeable } from "./stripe.js";
import "./cardSchema.js";

/**
 * L-RECEIPT-PAID-BY-CARD (Fable 1, 2026-12-22; contract 0.18.247): what the card has to pay of a ride, what it really
 * paid until now, and what is still open. Null on a ride that is not paid by card.
 *   - part: price less wallet part less Movera's discount (cardPays).
 *   - paid: every done row of card_ops for this ride (cardPiecesOf): the captured holds (kind capture: the main hold and
 *     trip_card_holds), the charge of the rest (kind charge, ref = the trip) and every card payment of the ride's debt
 *     (kind charge, ref = rider_card_debts.debt_id). A refund does not lower it.
 *   - open: the ride's card debt (open, next_payment, disputed), or the card part while the end is not charged yet.
 * paid + open can be less than part: what credit paid, was forgiven, written off or dropped as too small is in neither.
 */
export type CardOnReceipt = { part: number; paid: number; open: number };

const OPEN = new Set(["open", "next_payment", "disputed"]);

export async function cardOnReceipt(ex: Executor, trip: TripRow, now: Date): Promise<CardOnReceipt | null> {
  if (!isCardMethod(trip.payment_method)) return null;
  const part = cardPays(trip);
  const taken = (await cardPiecesOf(ex, trip.trip_id)).reduce((sum, p) => sum + p.amount, 0);
  const debt = await ex.selectFrom("rider_card_debts").select(["amount_minor", "status"]).where("trip_id", "=", trip.trip_id).executeTakeFirst();
  let open = 0;
  if (debt) open = OPEN.has(debt.status) ? Number(debt.amount_minor) : 0;
  else if (trip.card_state === "held" || (!trip.card_state && settlesWithoutHold(trip, now, await noHoldFrom(ex)))) {
    const due = Math.max(0, part - Number(trip.refunded_minor ?? 0));
    open = chargeable(due, trip.currency) ? Math.max(0, due - taken) : 0;
  }
  // Taken above the part (a change while Stripe answered) goes back to the card by itself: never shown as paid.
  return { part, paid: Math.min(part, taken), open };
}

/** Receipt.cardPart / cardPaid / cardOpen (rider and admin; the driver's copy has none of them). */
export async function cardReceiptFields(ex: Executor, trip: TripRow, now: Date): Promise<{ cardPart?: Money; cardPaid?: Money; cardOpen?: Money }> {
  const c = await cardOnReceipt(ex, trip, now);
  if (!c) return {};
  const m = (amountMinor: number) => ({ amountMinor, currency: trip.currency }) as Money;
  return { cardPart: m(c.part), cardPaid: m(c.paid), ...(c.open > 0 ? { cardOpen: m(c.open) } : {}) };
}
