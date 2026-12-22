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

/** The discount Movera paid on a card ride that ended paid (0 on any other ride): what the promotion's budget counts. */
export const cardDiscountPaid = (trip: Pick<TripRow, "status" | "payment_status" | "payment_method" | "fare_lines">): number =>
  isCardMethod(trip.payment_method) && paidEnd(trip) ? moveraDiscountOf(trip.fare_lines) : 0;
