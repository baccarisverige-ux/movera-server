import type { DiscountFareLine, DiscountSource } from "./ports.js";

/**
 * v0.18.213 draft (contract.json#promotions.engine; Rules plan/PROMOTIONS-STEPS-S2.md P1-P3, P6): the pure part of the
 * promotions engine. ONE discount per ride (never stacked). A voucher the rider typed always wins when it applies, even
 * when it saves less (then betterOfferHint is true: "Remove the code to use a better offer"). Without a voucher the best
 * saving wins, then the one ending soonest, then the oldest. Percent only (v1), capped per ride, only from the min fare,
 * only on the listed ride types, and never on tips or fees: the percent is taken of the ride part of the fare only.
 */

/** The ride part of the fare (contract.json#fareLines.rider). Fees, extras, tips (rider_raise) and debts are left out. */
export const DISCOUNTABLE_LINES: readonly string[] = ["base", "distance", "time", "stops", "waiting", "stop_waiting", "surge", "minimum_adjust", "maximum_adjust", "fixed_route"];

export type Offer = {
  source: DiscountSource;
  id: string;
  percentOff: number;
  capMinor: number;
  minFareMinor: number;
  /** Empty = every ride type. */
  categoryIds: readonly string[];
  minDistanceMeters: number;
  startsAt: Date;
  endsAt: Date;
  createdAt: Date;
};

export type PriceInput = { categoryId: string; fareLines: ReadonlyArray<{ code: string; amountMinor: number }>; distanceMeters: number };

export type Refusal = "ride_type" | "min_fare" | "min_distance" | "nothing_to_discount";

export type AppliedDiscount = { source: DiscountSource; id: string; amountMinor: number; percentOff: number; capMinor: number; paidBy: "movera" };

export type Pick = { applied: AppliedDiscount | null; betterOfferHint: boolean; voucherRefusal?: Refusal };

/** Sum of the ride-part lines, in minor units. */
export function discountableMinor(lines: PriceInput["fareLines"]): number {
  return lines.reduce((sum, l) => (DISCOUNTABLE_LINES.includes(l.code) ? sum + l.amountMinor : sum), 0);
}

/** percent of an amount in minor units, rounded half up ONCE (integers only, no float drift). */
export function percentOf(baseMinor: number, percent: number): number {
  if (baseMinor <= 0) return 0;
  return Math.floor((baseMinor * percent + 50) / 100);
}

/** The locked rule (% + cap) on a ride part: also used again when the fare changes on the way (P9). */
export function amountWith(lock: { percentOff: number; capMinor: number }, baseMinor: number): number {
  return Math.min(lock.capMinor, percentOf(baseMinor, lock.percentOff), Math.max(0, baseMinor));
}

/** What one offer gives on this price, or why it does not apply. */
export function amountFor(offer: Offer, price: PriceInput): { amountMinor: number } | { refused: Refusal } {
  if (offer.categoryIds.length > 0 && !offer.categoryIds.includes(price.categoryId)) return { refused: "ride_type" };
  const base = discountableMinor(price.fareLines);
  if (base < offer.minFareMinor) return { refused: "min_fare" };
  if (price.distanceMeters < offer.minDistanceMeters) return { refused: "min_distance" };
  const amountMinor = amountWith(offer, base);
  return amountMinor > 0 ? { amountMinor } : { refused: "nothing_to_discount" };
}

const applied = (o: Offer, amountMinor: number): AppliedDiscount => ({ source: o.source, id: o.id, amountMinor, percentOff: o.percentOff, capMinor: o.capMinor, paidBy: "movera" });

/** Best saving, then ending soonest, then oldest (then id, so the answer never depends on the list order). */
export function rank(a: { offer: Offer; amountMinor: number }, b: { offer: Offer; amountMinor: number }): number {
  if (a.amountMinor !== b.amountMinor) return b.amountMinor - a.amountMinor;
  const end = a.offer.endsAt.getTime() - b.offer.endsAt.getTime();
  if (end !== 0) return end;
  const age = a.offer.createdAt.getTime() - b.offer.createdAt.getTime();
  if (age !== 0) return age;
  return a.offer.id < b.offer.id ? -1 : a.offer.id > b.offer.id ? 1 : 0;
}

/** The best of the offers (promotions and invite credit) that apply, or null. */
export function bestOf(offers: readonly Offer[], price: PriceInput): { offer: Offer; amountMinor: number } | null {
  const fitting = offers.flatMap((offer) => {
    const r = amountFor(offer, price);
    return "amountMinor" in r ? [{ offer, amountMinor: r.amountMinor }] : [];
  });
  fitting.sort(rank);
  return fitting[0] ?? null;
}

/** P1 + P2 + P3: the ONE discount of a quote. */
export function pickDiscount(price: PriceInput, candidates: { voucher: Offer | null; offers: readonly Offer[] }): Pick {
  const best = bestOf(candidates.offers.filter((o) => o.source !== "voucher"), price);
  if (candidates.voucher !== null) {
    const v = amountFor(candidates.voucher, price);
    if ("amountMinor" in v) return { applied: applied(candidates.voucher, v.amountMinor), betterOfferHint: best !== null && best.amountMinor > v.amountMinor };
    return { applied: best === null ? null : applied(best.offer, best.amountMinor), betterOfferHint: false, voucherRefusal: v.refused };
  }
  return { applied: best === null ? null : applied(best.offer, best.amountMinor), betterOfferHint: false };
}

/** The fare line the discount becomes (ports.ts DiscountFareLine, Lane B job 1 credits it to the driver). */
export function discountLine(a: Pick["applied"]): DiscountFareLine | null {
  if (a === null || a.amountMinor <= 0) return null;
  return { kind: "discount", paidBy: "movera", amountMinor: a.amountMinor, source: { type: a.source, id: a.id } };
}

/** Rider receipt (Fable fix 6): full price, the discount line and what was paid always agree. */
export function receiptLines(fullPriceMinor: number, line: DiscountFareLine | null): { fullPriceMinor: number; discountMinor: number; paidMinor: number } {
  const discountMinor = Math.min(line?.amountMinor ?? 0, Math.max(0, fullPriceMinor));
  return { fullPriceMinor, discountMinor, paidMinor: fullPriceMinor - discountMinor };
}
