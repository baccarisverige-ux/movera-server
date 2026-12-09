/**
 * NEW CATEGORIES (Rules plan/NEWCAT-STEPS-S1.md, migration 0165; owner 2026-12-09 "It's only new cathegories and admin can
 * set its prices etc."): Wheelchair, Premium Electric, Women for women, Courier and Transport are normal catalog rows
 * (OFF until the admin switches them on per country; prices, oldest year, seats and texts are admin settings). Booster seat
 * is the existing child_seat extra relabelled; Pet is the existing pet row (unchanged). No gender data anywhere: Women for
 * women is a shell row with a normal switch, no rider or driver field and no matching by gender.
 */
export const NEW_CATEGORY_IDS: readonly string[] = ["wheelchair", "premium_electric", "women_for_women", "courier", "transport"];

/**
 * Fable check I.2: a trip of these categories is NEVER offered to a driver whose car in use lacks each of these APPROVED
 * car features: not as a fallback, not by an admin hand-send, whatever the country's extra-rules switch says.
 */
export const HARD_REQUIRED_FEATURES: Readonly<Record<string, readonly string[]>> = {
  wheelchair: ["ramp_or_lift", "wheelchair_restraints"],
};

export type FeaturesStatus = "pending" | "approved" | "rejected";

/**
 * Fable check I.3: car features count only after admin approval (like documents). The driver declares them (pending);
 * the admin approves them with the car (review approved), rejects them with it (review rejected) or sets them himself
 * (PATCH = approved). Anything else counts as no features.
 */
export function approvedFeatures(car: { features?: readonly string[] | null; features_status?: string | null } | undefined): string[] {
  if (car === undefined || car.features_status !== "approved") return [];
  return [...(car.features ?? [])];
}

/** The features of HARD_REQUIRED_FEATURES[categoryId] the car does not have approved (empty = fits or no hard rule). */
export function missingHardFeatures(categoryId: string, car: { features?: readonly string[] | null; features_status?: string | null } | undefined): string[] {
  const need = HARD_REQUIRED_FEATURES[categoryId];
  if (need === undefined) return [];
  const have = new Set(approvedFeatures(car));
  return need.filter((f) => !have.has(f));
}

/**
 * Defaults of a new row with no stored per-country rule (owner "Yes set in admin": every value stays admin-editable per
 * country): Premium Electric = Premium's oldest year, electric only; Wheelchair lists the wheelchair features (they are
 * enforced by HARD_REQUIRED_FEATURES in dispatch whatever the switch). Seats come from the catalog (Courier 2,
 * Transport = XL).
 */
export const NEW_ROW_DEFAULTS: Readonly<Record<string, { minYearFrom?: string; fuels?: string[]; requiredFeatures?: string[] }>> = {
  premium_electric: { minYearFrom: "premium", fuels: ["electric"] },
  wheelchair: { requiredFeatures: [...HARD_REQUIRED_FEATURES["wheelchair"]!] },
};
