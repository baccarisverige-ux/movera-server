/**
 * Lane B job 2 (contract 0.18.213 draft, plan/PROMOTIONS-STEPS-S2.md §J fix 1): the two interfaces the promotions engine
 * reads from other jobs. The engine only depends on these types; tests use fixtures built from them
 * (test/promotions/fixtures/{groups,credit}.ts) and b2/b3 swap in the real adapters once Lane B job 1 (driver credit)
 * and Lane C job 1 (rider groups) are merged. Nothing here is wired into the running server.
 */

/** Read-only view of rider groups (owned by Lane C job 1, `rider_groups*`). */
export interface GroupMembership {
  /** True when the rider is a member of the group at that moment (joined at or before `at`, not left before `at`). */
  isMember(riderId: string, groupId: string, at: Date): Promise<boolean>;
  /** When the rider (last) joined the group; null when never a member. */
  memberSince(riderId: string, groupId: string): Promise<Date | null>;
  /** Riders waiting for a place in a full group, first in line first. Empty when the group is not full / has no list. */
  waitingOrder(groupId: string): Promise<string[]>;
}

/** Who a discount came from (one per ride, never stacked: P1). */
export type DiscountSource = "voucher" | "promotion" | "invite";

/**
 * The fare line a discount becomes (P4 "Movera pays"). The driver earns the full fare; Lane B job 1 turns this line into
 * one `movera_credit` earnings entry of `amountMinor` for the driver of the trip.
 */
export interface DiscountFareLine {
  kind: "discount";
  paidBy: "movera";
  /** Positive amount in the trip currency's minor units (rounded half up, once). */
  amountMinor: number;
  source: { type: DiscountSource; id: string };
}

/** Driver credit for a discounted ride (owned by Lane B job 1 ledger: finish.ts / money.ts / earnings_entries). */
export interface DriverCredit {
  /** What the rider pays in the car: fare minus discount, never below 0. */
  cashDueMinor(fareMinor: number, discount: DiscountFareLine | null): number;
  /**
   * Book the `movera_credit` entry for the trip's driver at completion. Idempotent per trip (a second call for the same
   * trip returns the first entry). Called inside the completing transaction.
   */
  creditDriver(input: { tripId: string; driverId: string; currency: string; line: DiscountFareLine }): Promise<{ entryId: string; amountMinor: number }>;
}

/** The single rule both sides share: cash due = fare - discount, floored at 0. */
export function cashDue(fareMinor: number, discount: DiscountFareLine | null): number {
  return Math.max(0, fareMinor - (discount?.amountMinor ?? 0));
}
