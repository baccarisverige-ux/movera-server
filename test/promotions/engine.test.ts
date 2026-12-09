import { describe, expect, it } from "vitest";
import { amountFor, discountLine, discountableMinor, percentOf, pickDiscount, receiptLines, type Offer, type PriceInput } from "../../src/promotions/engine.js";
import { lockedAmount, runningAt, judgedAt } from "../../src/promotions/lock.js";
import { cashDue } from "../../src/promotions/ports.js";
import { may } from "../../src/promotions/roles.js";
import { LOOK_DEFAULTS, languagesMissing, promotionProblem, type PromotionInput } from "../../src/promotions/admin.js";
import { voucherProblem } from "../../src/promotions/vouchers.js";

/** v0.18.213 draft (Rules plan/PROMOTIONS-STEPS-S2.md a1): the pure engine rules. */
const T = (s: string) => new Date(s);
const offer = (o: Partial<Offer> & { id: string }): Offer => ({
  source: "promotion", percentOff: 20, capMinor: 5000, minFareMinor: 0, categoryIds: [], minDistanceMeters: 0,
  startsAt: T("2026-12-01T00:00:00Z"), endsAt: T("2026-12-31T00:00:00Z"), createdAt: T("2026-11-01T00:00:00Z"), ...o,
});
const price = (rideMinor: number, extra: Array<{ code: string; amountMinor: number }> = [], categoryId = "standard", distanceMeters = 5000): PriceInput => ({
  categoryId, distanceMeters, fareLines: [{ code: "base", amountMinor: rideMinor }, ...extra],
});

describe("promotions engine", () => {
  it("one_discount_no_stacking: two promotions and an invite credit give ONE applied discount", () => {
    const pick = pickDiscount(price(20000), { voucher: null, offers: [offer({ id: "a", percentOff: 10 }), offer({ id: "b", percentOff: 15 }), offer({ id: "inv", source: "invite", percentOff: 5 })] });
    expect(pick.applied).toEqual({ source: "promotion", id: "b", amountMinor: 3000, percentOff: 15, capMinor: 5000, paidBy: "movera" });
  });

  it("voucher_wins_even_if_smaller + better_offer_hint_when_voucher_smaller", () => {
    const pick = pickDiscount(price(20000), { voucher: offer({ id: "v", source: "voucher", percentOff: 5 }), offers: [offer({ id: "p", percentOff: 30 })] });
    expect(pick.applied?.source).toBe("voucher");
    expect(pick.applied?.amountMinor).toBe(1000);
    expect(pick.betterOfferHint).toBe(true);
    const bigger = pickDiscount(price(20000), { voucher: offer({ id: "v", source: "voucher", percentOff: 40 }), offers: [offer({ id: "p", percentOff: 30 })] });
    expect([bigger.applied?.id, bigger.betterOfferHint]).toEqual(["v", false]);
  });

  it("voucher_removed_best_promo_applies (and a voucher that does not fit falls back with its reason)", () => {
    const offers = [offer({ id: "p1", percentOff: 10 }), offer({ id: "p2", percentOff: 25 })];
    expect(pickDiscount(price(20000), { voucher: null, offers }).applied?.id).toBe("p2");
    const misfit = pickDiscount(price(20000), { voucher: offer({ id: "v", source: "voucher", categoryIds: ["xl"] }), offers });
    expect([misfit.applied?.id, misfit.voucherRefusal, misfit.betterOfferHint]).toEqual(["p2", "ride_type", false]);
  });

  it("tie_break_soonest_then_oldest", () => {
    const sameSaving = [
      offer({ id: "late", endsAt: T("2026-12-30T00:00:00Z") }),
      offer({ id: "soon-new", endsAt: T("2026-12-20T00:00:00Z"), createdAt: T("2026-11-10T00:00:00Z") }),
      offer({ id: "soon-old", endsAt: T("2026-12-20T00:00:00Z"), createdAt: T("2026-11-02T00:00:00Z") }),
    ];
    expect(pickDiscount(price(10000), { voucher: null, offers: sameSaving }).applied?.id).toBe("soon-old");
    expect(pickDiscount(price(10000), { voucher: null, offers: [...sameSaving].reverse() }).applied?.id).toBe("soon-old");
  });

  it("percent_cap_min_fare_ride_types", () => {
    const o = offer({ id: "p", percentOff: 50, capMinor: 3000, minFareMinor: 8000, categoryIds: ["standard"] });
    expect(amountFor(o, price(10000))).toEqual({ amountMinor: 3000 });
    expect(amountFor(o, price(7999))).toEqual({ refused: "min_fare" });
    expect(amountFor(o, price(10000, [], "xl"))).toEqual({ refused: "ride_type" });
    expect(amountFor(offer({ id: "q", percentOff: 10, capMinor: 3000 }), price(10000))).toEqual({ amountMinor: 1000 });
  });

  it("never_on_tips_or_fees: only the ride part counts, for the percent and the min fare", () => {
    const lines = price(10000, [
      { code: "pickup_fee", amountMinor: 2000 }, { code: "app_fee", amountMinor: 500 }, { code: "rider_raise", amountMinor: 3000 },
      { code: "outstanding_fee", amountMinor: 4000 }, { code: "reservation_fee", amountMinor: 1000 }, { code: "surge", amountMinor: 2000 },
    ]);
    expect(discountableMinor(lines.fareLines)).toBe(12000);
    expect(amountFor(offer({ id: "p", percentOff: 10 }), lines)).toEqual({ amountMinor: 1200 });
    expect(amountFor(offer({ id: "p", minFareMinor: 12001 }), lines)).toEqual({ refused: "min_fare" });
  });

  it("refuse_under_min_distance", () => {
    expect(amountFor(offer({ id: "p", minDistanceMeters: 1500 }), price(10000, [], "standard", 1499))).toEqual({ refused: "min_distance" });
    expect(amountFor(offer({ id: "p", minDistanceMeters: 1500 }), price(10000, [], "standard", 1500))).toEqual({ amountMinor: 2000 });
  });

  it("rounding_minor_units_half_up_once", () => {
    expect(percentOf(1250, 10)).toBe(125);
    expect(percentOf(1255, 10)).toBe(126); // 125.5 -> 126
    expect(percentOf(1254, 10)).toBe(125); // 125.4 -> 125
    expect(percentOf(333, 15)).toBe(50); // 49.95 -> 50
    expect(percentOf(0, 50)).toBe(0);
    // Once: the lines are summed first, then one rounding (two lines of 5 at 10 % = 1, not 0.5 + 0.5 rounded twice = 2).
    expect(amountFor(offer({ id: "p", percentOff: 10 }), price(5, [{ code: "distance", amountMinor: 5 }]))).toEqual({ amountMinor: 1 });
  });

  it("fare_change_reapplies_pct_and_cap and price_lock_after_accept (pure part)", () => {
    const lock = { percentOff: 20, capMinor: 3000, amountMinor: 2000 };
    expect(lockedAmount(lock, null)).toBe(2000);
    expect(lockedAmount(lock, 12000)).toBe(2400);
    expect(lockedAmount(lock, 50000)).toBe(3000);
    expect(lockedAmount(lock, 0)).toBe(0);
  });

  it("scheduled_promo_must_run_at_pickup", () => {
    const w = { startsAt: T("2026-12-10T08:00:00Z"), endsAt: T("2026-12-11T08:00:00Z") };
    const now = T("2026-12-09T12:00:00Z");
    expect(runningAt(w, judgedAt(T("2026-12-10T09:00:00Z"), now))).toBe(true);
    expect(runningAt(w, judgedAt(null, now))).toBe(false);
    expect(runningAt(w, judgedAt(T("2026-12-11T08:00:00Z"), now))).toBe(false);
  });

  it("receipt_full_discount_paid_agree + DriverCredit cashDue", () => {
    const line = discountLine({ source: "promotion", id: "p", amountMinor: 2500, percentOff: 25, capMinor: 5000, paidBy: "movera" });
    expect(line).toEqual({ kind: "discount", paidBy: "movera", amountMinor: 2500, source: { type: "promotion", id: "p" } });
    const r = receiptLines(10000, line);
    expect(r).toEqual({ fullPriceMinor: 10000, discountMinor: 2500, paidMinor: 7500 });
    expect(r.fullPriceMinor - r.discountMinor).toBe(r.paidMinor);
    expect(cashDue(10000, line)).toBe(r.paidMinor);
    expect(cashDue(1000, line)).toBe(0);
    expect(discountLine(null)).toBeNull();
  });
});

const base: PromotionInput = {
  country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", names: { sv: "Jul", en: "Christmas", fr: "Noël" }, texts: { sv: "a", en: "b", fr: "c" },
  audience: "group", groupId: "grp_1", percentOff: 20, capMinor: 5000, ridesPerRider: 3, budgetMinor: 100000, startsLocal: "2026-12-10T00:00", endsLocal: "2026-12-31T00:00",
};

describe("promotions admin rules", () => {
  it("save_refused_without_fraud_limits", () => {
    expect(promotionProblem(base)).toBeNull();
    for (const k of ["capMinor", "ridesPerRider", "budgetMinor"] as const) {
      expect(promotionProblem({ ...base, [k]: null })).toBe("fraud_limits_required");
      expect(promotionProblem({ ...base, [k]: 0 })).toBe("fraud_limits_required");
    }
    expect(voucherProblem({ code: "JUL-2026", country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", percentOff: 10, capMinor: 1000, maxUsesTotal: null, maxUsesPerRider: 1, budgetMinor: 1000, startsLocal: "x", endsLocal: "y" })).toBe("fraud_limits_required");
  });

  it("everyone_without_budget_blocked", () => {
    expect(promotionProblem({ ...base, audience: "everyone", budgetMinor: null })).toBe("everyone_needs_budget");
    expect(promotionProblem({ ...base, audience: "everyone" })).toBeNull();
  });

  it("look_defaults_black_blue, colours checked, designs carry a media id only", () => {
    expect(LOOK_DEFAULTS).toEqual({ bandColour: "#000000", tagColour: "#2563EB" });
    expect(promotionProblem({ ...base, tagColour: "blue" })).toBe("colour_invalid");
    expect(promotionProblem({ ...base, designs: [{ mediaId: "med_1" }] })).toBeNull();
    expect(promotionProblem({ ...base, designs: [{ mediaId: "med_1", url: "https://x/y.png" } as never] })).toBe("design_media_id_only");
    expect(promotionProblem({ ...base, designs: [{ mediaId: "" }] })).toBe("design_media_id_only");
  });

  it("three_languages_before_start", () => {
    expect(languagesMissing({ names: { sv: "a", en: "b", fr: "c" }, texts: { sv: "a", en: "b", fr: "c" } })).toEqual([]);
    expect(languagesMissing({ names: { sv: "a", en: "b" }, texts: { sv: "a", en: "b", fr: " " } })).toEqual(["fr"]);
  });

  it("marketing_cannot_start: roles", () => {
    const marketing = { role: "content", perms: ["riders.promotions"] };
    const senior = { role: "ops", perms: ["riders.promotions", "riders.promotions.start"] };
    expect([may(marketing, "draft"), may(marketing, "start"), may(marketing, "everyone"), may(marketing, "budget"), may(marketing, "look")]).toEqual([true, false, false, false, false]);
    expect([may(senior, "start"), may(senior, "pause"), may(senior, "budget"), may(senior, "everyone")]).toEqual([true, true, true, true]);
    expect(may({ role: "super" }, "look")).toBe(true);
    expect(may({ role: "content", perms: ["riders.promotions.look"] }, "look")).toBe(true);
  });
});
