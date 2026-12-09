import { amountWith } from "./engine.js";

/**
 * v0.18.213 draft (contract.json#promotions.priceLock; P9): an accepted quote keeps its discount. The hold stores the %
 * and the cap it was booked with; when the fare changes on the way the SAME % and cap are applied again to the new ride
 * part (never the promotion's current numbers, which an admin may have changed since). A booked ride: the promotion
 * must be running at the pickup time, and the discount is locked at booking.
 */

export type Lock = { percentOff: number; capMinor: number; amountMinor: number };

/** The discount after a re-price: the booked amount when the fare did not change (null), else the same % and cap again. */
export function lockedAmount(lock: Lock, changedBaseMinor: number | null): number {
  if (changedBaseMinor === null) return lock.amountMinor;
  return amountWith(lock, changedBaseMinor);
}

/** Running at that instant: start included, end excluded. */
export function runningAt(window: { startsAt: Date; endsAt: Date }, at: Date): boolean {
  return window.startsAt.getTime() <= at.getTime() && at.getTime() < window.endsAt.getTime();
}

/** The instant a quote is judged at: the pickup time of a booked ride, else now. */
export function judgedAt(pickupAt: Date | null, now: Date): Date {
  return pickupAt ?? now;
}
