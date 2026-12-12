/**
 * Lane B job 2 (contract 0.18.213 draft, plan/PROMOTIONS-STEPS-S2.md §J fix 1): what the promotions engine reads from
 * and gives to other jobs. Tests use fixtures built from these (test/promotions/fixtures/groups.ts); b2/b3 swap in the
 * real adapters once Lane B job 1 (Movera credit, server PR #376) and Lane C job 1 (rider groups, server PR #377) merge.
 * Agreed with both builders 2026-12-09 (their replies: Lane C "OK with 3 changes", Lane B "CHANGES"); nothing here is
 * wired into the running server.
 */

/**
 * Rider groups (Lane C job 1, rider_group_members: the CURRENT state as of the last finished recount, no history).
 * Membership is therefore "now" only; promotions keep their own enrolment, so a rider who leaves the group keeps it.
 */
export interface GroupMembership {
  /** state member in an active group, now. */
  isMember(riderId: string, groupId: string): Promise<boolean>;
  /** When the rider FIRST matched the group (kept across recounts); null when not in the group. */
  firstMatchedAt(riderId: string, groupId: string): Promise<Date | null>;
  /** Waiting riders of a full group, first_matched_at then rider_id; [] when not full or archived. Changes on a recount. */
  waitingOrder(groupId: string): Promise<string[]>;
  /** rider_group_uses: a running / paused promotion marks the group in use (rule edits and archiving answer 409 group_in_use). */
  markUse(groupId: string, promotionId: string, promotionName: string, active: boolean): Promise<void>;
  /** Ask for a recount (recount_state requested), e.g. when a promotion starts. */
  requestRecount(groupId: string): Promise<void>;
}

/**
 * The discount fare line (Lane B job 1 shape, contract FareLine): a memo line OUTSIDE the total (total = full fare), the
 * amount NEGATIVE, paidBy movera (allowed on the discount line only). `source` is optional (added by 0.18.213). The line
 * is put in the trip's fare_lines at booking; Lane B then fixes the Movera credit at board (fixMoveraCredit:
 * credit = cash trip AND CountryRules.moveraCredit.enabled ? min(discount, fare - wallet) : 0) and writes one
 * movera_credit entry at the paid end (creditTrip). Promotions never write the driver ledger itself; a refusal after
 * board goes through reverseMoveraCredit(trx, tripId, "fraud", now).
 */
export type DiscountFareLine = {
  code: "discount";
  amount: { amountMinor: number; currency: string };
  paidBy: "movera";
  source?: { type: "promotion" | "invite"; id: string };
};

export function discountFareLine(amountMinor: number, currency: string, source: { type: "promotion" | "invite"; id: string }): DiscountFareLine | null {
  if (amountMinor <= 0) return null;
  return { code: "discount", amount: { amountMinor: -amountMinor, currency }, paidBy: "movera", source };
}
