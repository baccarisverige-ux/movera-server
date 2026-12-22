import { describe, expect, it } from "vitest";
import { contract } from "../../src/contract/contract.js";
import { amountFor, DISCOUNTABLE_LINES, discountLine, discountableMinor, percentOf, pickDiscount, receiptLines, type Offer, type PriceInput } from "../../src/promotions/engine.js";
import { lockedAmount, runningAt, judgedAt } from "../../src/promotions/lock.js";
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

describe("owner rule 2026-12-11: Movera never pays from its own pocket", () => {
  // discount = min(percent of the fare, the promotion's max per ride, Movera's commission on that ride). Amounts in öre.
  const KR = 100;
  const ride = (fareKr: number, commissionKr: number): PriceInput => ({ ...price(fareKr * KR), commissionMinor: commissionKr * KR });

  it("worked_example_1000kr_10_percent: 100 kr off", () => {
    expect(pickDiscount(ride(1000, 200), [offer({ id: "p", percentOff: 10, capMinor: 100 * KR })])?.amountMinor).toBe(100 * KR);
  });

  it("worked_example_1000kr_30_percent_capped_at_100kr", () => {
    expect(pickDiscount(ride(1000, 200), [offer({ id: "p", percentOff: 30, capMinor: 100 * KR })])?.amountMinor).toBe(100 * KR);
  });

  it("small_fare_commission_below_cap: the discount equals the commission", () => {
    // 200 kr fare, 30 % = 60 kr, cap 100 kr, Movera's commission 40 kr → 40 kr.
    expect(pickDiscount(ride(200, 40), [offer({ id: "p", percentOff: 30, capMinor: 100 * KR })])?.amountMinor).toBe(40 * KR);
  });

  it("no_commission_no_discount; the best offer is judged after the limit", () => {
    expect(pickDiscount(ride(200, 0), [offer({ id: "p", percentOff: 30 })])).toBeNull();
    const two = pickDiscount(ride(200, 40), [offer({ id: "late", percentOff: 50, endsAt: T("2026-12-30T00:00:00Z") }), offer({ id: "soon", percentOff: 30, endsAt: T("2026-12-20T00:00:00Z") })]);
    // Both give 40 kr after the limit: the one ending soonest wins.
    expect(two).toMatchObject({ id: "soon", amountMinor: 40 * KR });
  });
});

describe("promotions engine", () => {
  it("one_discount_no_stacking: two promotions and an invite credit give ONE applied discount", () => {
    const pick = pickDiscount(price(20000), [offer({ id: "a", percentOff: 10 }), offer({ id: "b", percentOff: 15 }), offer({ id: "inv", source: "invite", percentOff: 5 })]);
    expect(pick).toEqual({ source: "promotion", id: "b", amountMinor: 3000, percentOff: 15, capMinor: 5000, paidBy: "movera" });
    expect(pickDiscount(price(20000), [])).toBeNull();
  });

  it("best automatic offer wins (no voucher logic in rides)", () => {
    const offers = [offer({ id: "p1", percentOff: 10 }), offer({ id: "p2", percentOff: 25 }), offer({ id: "p3", percentOff: 50, capMinor: 9000, categoryIds: ["xl"] })];
    expect(pickDiscount(price(20000), offers)?.id).toBe("p2");
    expect(pickDiscount(price(20000, [], "xl"), offers)?.id).toBe("p3");
  });

  it("tie_break_soonest_then_oldest", () => {
    const sameSaving = [
      offer({ id: "late", endsAt: T("2026-12-30T00:00:00Z") }),
      offer({ id: "soon-new", endsAt: T("2026-12-20T00:00:00Z"), createdAt: T("2026-11-10T00:00:00Z") }),
      offer({ id: "soon-old", endsAt: T("2026-12-20T00:00:00Z"), createdAt: T("2026-11-02T00:00:00Z") }),
    ];
    expect(pickDiscount(price(10000), sameSaving)?.id).toBe("soon-old");
    expect(pickDiscount(price(10000), [...sameSaving].reverse())?.id).toBe("soon-old");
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

  it("L-WAITING-LINES-CONTRACT: the discounted lines are the contract's list, less paid waiting (rule R9; contract 0.18.247 still names it)", () => {
    const engine = (contract as unknown as { promotions: { engine: { discountableLines: string[] } } }).promotions.engine;
    // On purpose: contract 0.18.248 takes these two out of its list; then this difference is empty.
    const R9_NOT_DISCOUNTED = ["waiting", "stop_waiting"];
    expect(engine.discountableLines.filter((code) => !DISCOUNTABLE_LINES.includes(code))).toEqual(R9_NOT_DISCOUNTED);
    expect(DISCOUNTABLE_LINES.filter((code) => !engine.discountableLines.includes(code))).toEqual([]);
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

  it("receipt_full_discount_paid_agree + the Lane B fare line shape (negative memo line, paidBy movera)", () => {
    const line = discountLine({ source: "promotion", id: "p", amountMinor: 2500, percentOff: 25, capMinor: 5000, paidBy: "movera" }, "SEK");
    expect(line).toEqual({ code: "discount", amount: { amountMinor: -2500, currency: "SEK" }, paidBy: "movera", source: { type: "promotion", id: "p" } });
    const r = receiptLines(10000, line);
    expect(r).toEqual({ fullPriceMinor: 10000, discountMinor: 2500, paidMinor: 7500 });
    expect(r.fullPriceMinor - r.discountMinor).toBe(r.paidMinor);
    expect(receiptLines(1000, line)).toEqual({ fullPriceMinor: 1000, discountMinor: 1000, paidMinor: 0 });
    expect(discountLine(null, "SEK")).toBeNull();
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
    const v = { code: "JUL-2026", country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", amountMinor: 5000, maxUsesTotal: 10, budgetMinor: 50000, startsLocal: "x", endsLocal: "y" };
    expect(voucherProblem(v)).toBeNull();
    expect(voucherProblem({ ...v, maxUsesTotal: null })).toBe("fraud_limits_required");
    expect(voucherProblem({ ...v, budgetMinor: null })).toBe("fraud_limits_required");
    expect(voucherProblem({ ...v, budgetMinor: 4999 })).toBe("limits_invalid");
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
