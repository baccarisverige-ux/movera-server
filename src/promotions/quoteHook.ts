import type { Executor } from "../db/db.js";
import { canUse } from "./enrol.js";
import { pickDiscount, type AppliedDiscount, type PriceInput, type Refusal } from "./engine.js";
import { judgedAt } from "./lock.js";
import type { GroupMembership } from "./ports.js";
import { promotionOffer, runningPromotions } from "./store.js";
import { promotionsEnabled } from "./switch.js";
import { checkVoucher, recordRedemption, type VoucherCheck } from "./vouchers.js";

/**
 * v0.18.213 draft (contract.json#promotions.quote; P1-P3, P5, P9): what a quote gets. NOT called yet: b2 adds one call in
 * src/quotes/service.ts createQuotes (per category, inside its transaction) and stores the answer on the quote.
 * - The country's CountryRules.promotions.enabled OFF: nothing (the quote is exactly today's).
 * - A typed voucher that applies always wins (betterOfferHint when an enrolled promotion would save more).
 * - A voucher that does not apply (unknown, expired, used up, wrong ride type…) gives the best promotion instead and
 *   says why in voucherStatus. Typing or removing a code is a NEW quote (the rider app asks again); a booked ride keeps
 *   the discount of the quote it booked (holds.ts).
 * - A booked ride is judged at its pickup time: the promotion must be running then.
 */

export type QuoteDiscountInput = PriceInput & {
  riderId: string;
  country: string;
  zoneId: string;
  currency: string;
  pickupAt: Date | null;
  quoteId: string | null;
  voucherCode: string | null;
  now: Date;
};

export type VoucherStatus = VoucherCheck["status"] | Refusal;

export type QuoteDiscount = { appliedDiscount: AppliedDiscount | null; betterOfferHint: boolean; voucherStatus?: VoucherStatus };

export const NO_DISCOUNT: QuoteDiscount = { appliedDiscount: null, betterOfferHint: false };

export async function applyPromotion(ex: Executor, deps: { groups: GroupMembership }, input: QuoteDiscountInput): Promise<QuoteDiscount> {
  if (!(await promotionsEnabled(ex, input.country))) return NO_DISCOUNT;
  const at = judgedAt(input.pickupAt, input.now);
  const offers = [];
  for (const p of await runningPromotions(ex, input.country, input.zoneId, input.currency, at)) {
    if (await canUse(ex, deps.groups, p, input.riderId, at)) offers.push(promotionOffer(p));
  }
  const typed = input.voucherCode !== null && input.voucherCode.trim() !== "" ? await checkVoucher(ex, input.voucherCode, input.riderId, input.country, input.currency, at) : null;
  const voucher = typed?.status === "applied" ? typed.offer : null;
  const pick = pickDiscount(input, { voucher, offers });
  const voucherStatus: VoucherStatus | undefined = typed === null ? undefined : typed.status !== "applied" ? typed.status : pick.voucherRefusal ?? "applied";
  if (typed?.status === "applied" && pick.applied?.source === "voucher" && input.quoteId !== null) {
    await recordRedemption(ex, typed.row.voucher_id, input.riderId, input.quoteId, pick.applied.amountMinor, input.now);
  }
  return { appliedDiscount: pick.applied, betterOfferHint: pick.betterOfferHint, ...(voucherStatus !== undefined ? { voucherStatus } : {}) };
}
