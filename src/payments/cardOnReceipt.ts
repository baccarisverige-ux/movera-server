import type { Executor } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import type { Money } from "../rules/money.js";
import { cardPays, noHoldFrom, paidEnd, settlesWithoutHold } from "./cardPays.js";
import { cardPiecesOf } from "./cardRefund.js";
import { isCardMethod } from "./cardZone.js";
import "./cardSchema.js";

/**
 * L-RECEIPT-PAID-BY-CARD (Fable 1, 2026-12-22; contract 0.18.247): what the card has to pay of a ride, what it really
 * paid until now, and what is still open. Null on a ride that is not paid by card.
 *   - part: price less wallet part less Movera's discount (cardPays).
 *   - paid: every done row of card_ops for this ride (cardPiecesOf): the captured holds (kind capture: the main hold and
 *     trip_card_holds), the charge of the rest (kind charge, ref = the trip) and every card payment of the ride's debt
 *     (kind charge, ref = rider_card_debts.debt_id). A refund does not lower it.
 *   - open: the ride's card debt while it is open, next_payment or disputed, nothing else. A ride that is just being charged
 *     has nothing open (Fable 1: being charged is not "not paid").
 * paid + open can be less than part: what credit paid, was forgiven, written off or dropped as too small is in neither.
 */
export type CardOnReceipt = { part: number; paid: number; open: number };

const OPEN = new Set(["open", "next_payment", "disputed"]);

export async function cardOnReceipt(ex: Executor, trip: TripRow): Promise<CardOnReceipt | null> {
  if (!isCardMethod(trip.payment_method)) return null;
  const part = cardPays(trip);
  const taken = (await cardPiecesOf(ex, trip.trip_id)).reduce((sum, p) => sum + p.amount, 0);
  const debt = await ex.selectFrom("rider_card_debts").select(["amount_minor", "status"]).where("trip_id", "=", trip.trip_id).executeTakeFirst();
  const open = debt && OPEN.has(debt.status) ? Number(debt.amount_minor) : 0;
  // Taken above the part (a change while Stripe answered) goes back to the card by itself: never shown as paid.
  return { part, paid: Math.min(part, taken), open };
}

/**
 * L-INVOICE-FIRST-MINUTE: the card job still has to charge this ended ride (its hold is not settled yet, or nothing was held
 * and the rest is charged on the saved card). False when the card has nothing left to pay, and once the job has settled it.
 */
export async function cardStillToCharge(ex: Executor, trip: TripRow, now: Date): Promise<boolean> {
  if (!isCardMethod(trip.payment_method) || !paidEnd(trip) || cardPays(trip) - Number(trip.refunded_minor ?? 0) <= 0) return false;
  const from = await noHoldFrom(ex);
  if (trip.card_state === "held" || settlesWithoutHold(trip, now, from)) return true;
  // F22 5D (ANSWERS-F 19:52): a ride with nothing held, ended after the 7-day rule was deployed, past its 7 days, whose card
  // part never came in (no charge taken or out, no card debt): its invoice waits until an admin has solved the alert
  // card_part_never_charged:<trip>. Never an invoice that says paid when nothing came in.
  if (trip.card_state || trip.payment_intent_id || from === null || !trip.ended_at || trip.ended_at.getTime() <= from.getTime()) return false;
  if (await ex.selectFrom("card_ops").select("op_key").where("ref_id", "=", trip.trip_id).where("kind", "=", "charge").where("status", "<>", "declined").executeTakeFirst()) return false;
  if (await ex.selectFrom("rider_card_debts").select("debt_id").where("trip_id", "=", trip.trip_id).executeTakeFirst()) return false;
  const alert = await ex.selectFrom("card_alerts").select("solved_at").where("alert_key", "=", `card_part_never_charged:${trip.trip_id}`).executeTakeFirst();
  return !alert?.solved_at;
}

/** Receipt.cardPart / cardPaid / cardOpen (rider and admin; the driver's copy has none of them). */
export async function cardReceiptFields(ex: Executor, trip: TripRow): Promise<{ cardPart?: Money; cardPaid?: Money; cardOpen?: Money }> {
  const c = await cardOnReceipt(ex, trip);
  if (!c) return {};
  const m = (amountMinor: number) => ({ amountMinor, currency: trip.currency }) as Money;
  return { cardPart: m(c.part), cardPaid: m(c.paid), ...(c.open > 0 ? { cardOpen: m(c.open) } : {}) };
}
