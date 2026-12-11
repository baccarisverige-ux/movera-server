import type { Executor } from "../db/db.js";
import { canUse } from "./enrol.js";
import { pickDiscount, type AppliedDiscount, type PriceInput } from "./engine.js";
import { judgedAt } from "./lock.js";
import type { GroupMembership } from "./ports.js";
import { promotionOffer, runningPromotions } from "./store.js";
import { promotionsEnabled } from "./switch.js";

/**
 * v0.18.213 draft (contract.json#promotions.quote; P1, P5, P9): the automatic discount a quote gets. NOT called yet: b2
 * adds one call in src/quotes/service.ts createQuotes (per category, inside its transaction), stores the answer on the
 * quote and puts the discount fare line (engine.ts discountLine) in the trip's fare_lines at booking.
 * - The country's CountryRules.promotions.enabled OFF: nothing (the quote is exactly today's).
 * - Only promotions the rider is enrolled in (enrolled on the first qualifying look) and has rides left on.
 * - A booked ride is judged at its pickup time: the promotion must be running then.
 * Vouchers are not ride discounts (wallet credit, vouchers.ts).
 */

export type QuoteDiscountInput = PriceInput & {
  riderId: string;
  country: string;
  zoneId: string;
  currency: string;
  pickupAt: Date | null;
  now: Date;
};

export type QuoteDiscount = { appliedDiscount: AppliedDiscount | null };

export const NO_DISCOUNT: QuoteDiscount = { appliedDiscount: null };

export async function applyPromotion(ex: Executor, deps: { groups: GroupMembership }, input: QuoteDiscountInput): Promise<QuoteDiscount> {
  if (!(await promotionsEnabled(ex, input.country))) return NO_DISCOUNT;
  const at = judgedAt(input.pickupAt, input.now);
  const offers = [];
  for (const p of await runningPromotions(ex, input.country, input.zoneId, input.currency, at)) {
    if (await canUse(ex, deps.groups, p, input.riderId, at)) offers.push(promotionOffer(p));
  }
  return { appliedDiscount: pickDiscount(input, offers) };
}
