import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { moveraDiscountOf } from "../finance/moveraCredit.js";
import { isCardMethod } from "./cardZone.js";

/**
 * Plan job 3, moved to card (owner 2026-12-22): a ride booked "pay in the car" with a promotion keeps its discount when
 * the rider moves it to card. The discount is the fare line { code: discount, paidBy: movera } the receipt and the invoice
 * print; trips.fare_minor stays the full price. Every card amount (the hold, an extra hold, the capture, the debt after
 * a refused charge, the refund room) comes from cardPays, so they are always the number the rider was shown.
 * The driver is paid on the full price as before and gets NO movera_credit entry on a card ride: Movera pays the discount
 * by receiving less from the card. A ride without the line: price less wallet, exactly as before.
 */
export type CardPrice = { fare_minor: unknown; wallet_applied_minor?: unknown; fare_lines: unknown };

/** What the card pays of a price: the price − the wallet part − Movera's discount line, never below 0. */
export const cardPays = (p: CardPrice): number => Math.max(0, Number(p.fare_minor ?? 0) - Number(p.wallet_applied_minor ?? 0) - moveraDiscountOf(p.fare_lines));

const PAID = new Set(["captured", "partially_refunded", "refunded"]);
/** A paid end: completed, an early end, a driver's end on board, or a fee (a fee's own lines hold no discount). */
export const paidEnd = (trip: Pick<TripRow, "status" | "payment_status">): boolean => trip.status === "completed" || PAID.has(trip.payment_status ?? "");

const NO_HOLD_MARK = "0221_no_hold_charge_from.sql";
/** When the rule below was deployed: the moment its marker migration ran, or null when there is no such row. */
export async function noHoldFrom(ex: Executor): Promise<Date | null> {
  return (await sql<{ applied_at: Date }>`SELECT applied_at FROM schema_migrations WHERE name = ${NO_HOLD_MARK}`.execute(ex)).rows[0]?.applied_at ?? null;
}
/** How long after its end a ride that never had a hold is still charged (cardSweep); older rides are left as they are. */
export const NO_HOLD_CHARGE_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Payment audit 6 (2026-12-22): a card ride with nothing held (Movera credit covered the whole price at booking) whose end
 * the card job still settles: the card part is charged on the saved card, or becomes the card debt. Never a ride that
 * ended before this rule was deployed (`from` = noHoldFrom; null = not known = nobody).
 */
export const settlesWithoutHold = (trip: Pick<TripRow, "status" | "payment_status" | "payment_method" | "ended_at"> & { card_state?: string | null; payment_intent_id?: string | null }, now: Date, from: Date | null): boolean =>
  isCardMethod(trip.payment_method) && !trip.card_state && !trip.payment_intent_id && paidEnd(trip) && trip.ended_at !== null && from !== null && trip.ended_at.getTime() > from.getTime() && now.getTime() - trip.ended_at.getTime() <= NO_HOLD_CHARGE_MS;

/**
 * A paid card ride with nothing held that is never charged any more: it ended before the rule above was deployed, or longer
 * ago than NO_HOLD_CHARGE_MS. Its card part never came in, so no refund may pay it out (Fable 1, 2026-12-22).
 */
export const cardNeverPaid = (trip: Parameters<typeof settlesWithoutHold>[0], now: Date, from: Date | null): boolean =>
  isCardMethod(trip.payment_method) && !trip.card_state && !trip.payment_intent_id && paidEnd(trip) && trip.ended_at !== null && !settlesWithoutHold(trip, now, from);

/** The discount Movera paid on a card ride that ended paid (0 on any other ride): what the promotion's budget counts. */
export const cardDiscountPaid = (trip: Pick<TripRow, "status" | "payment_status" | "payment_method" | "fare_lines">): number =>
  isCardMethod(trip.payment_method) && paidEnd(trip) ? moveraDiscountOf(trip.fare_lines) : 0;

/**
 * What the rider paid on a paid trip end: on a pay-in-car trip the cash taken + the wallet part; on a card / in-app trip
 * the whole fare (the card paid fare − wallet, BQ-M25: no cash is booked there), less Movera's discount on a ride moved to
 * card (cardPays: the card never paid that part). An old row without counted cash: the fare.
 */
export function paidByRider(trip: Pick<TripRow, "payment_method" | "fare_minor" | "fare_lines" | "cash_collected_minor" | "wallet_applied_minor">): number {
  if (isCardMethod(trip.payment_method)) return Number(trip.wallet_applied_minor ?? 0) + cardPays(trip);
  if (trip.payment_method !== "cash" || trip.cash_collected_minor === null) return Number(trip.fare_minor);
  return Number(trip.cash_collected_minor) + Number(trip.wallet_applied_minor ?? 0);
}
