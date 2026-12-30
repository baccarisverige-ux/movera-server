import { ApiError } from "../http/errors.js";

/**
 * v0.18.213 draft (contract.json#promotions.roles; P14): marketing makes groups and drafts; a senior admin starts,
 * pauses, ends, changes the budget and may choose "everyone"; the category editor sets the colours. Every save,
 * start, pause and budget change is written in the admin audit (admin.ts).
 * Permissions (added to contract.json#adminPermissions by 0.18.213): riders.promotions (drafts, existing),
 * riders.promotions.start (senior), riders.promotions.look (colours). super has all.
 */

export type PromotionAction = "draft" | "start" | "pause" | "end" | "budget" | "everyone" | "look" | "voucher";

export const PERMISSION_OF: Record<PromotionAction, string> = {
  draft: "riders.promotions",
  // Owner 2026-12-29 (fault 3 "Finance admin, max 500 kr"; contract.json#promotions.vouchers.moneyRules): a voucher is
  // wallet money, so only a finance admin makes, pauses or ends one.
  voucher: "finance.edit",
  start: "riders.promotions.start",
  pause: "riders.promotions.start",
  end: "riders.promotions.start",
  budget: "riders.promotions.start",
  everyone: "riders.promotions.start",
  look: "riders.promotions.look",
};

export function may(who: { role?: string; perms?: readonly string[] }, action: PromotionAction): boolean {
  if (who.role === "super") return true;
  return (who.perms ?? []).includes(PERMISSION_OF[action]);
}

export function requireMay(who: { role?: string; perms?: readonly string[] }, action: PromotionAction): void {
  if (!may(who, action)) throw new ApiError("forbidden", `Your role may not do this on a promotion (${action}).`, { reason: "promotion_role" });
}
