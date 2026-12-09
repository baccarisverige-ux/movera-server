import type { GroupMembership } from "../../../src/promotions/ports.js";

/**
 * Fixture of the GroupMembership port (src/promotions/ports.ts), Lane C job 1 stands in here until b3. Memberships are
 * [joinedAt, leftAt | null] spans; waiting lists in line order.
 */
export class FixtureGroups implements GroupMembership {
  private readonly spans = new Map<string, Array<{ joined: Date; left: Date | null }>>();
  private readonly waiting = new Map<string, string[]>();

  join(riderId: string, groupId: string, at: Date): this {
    const k = `${groupId}/${riderId}`;
    this.spans.set(k, [...(this.spans.get(k) ?? []), { joined: at, left: null }]);
    return this;
  }

  leave(riderId: string, groupId: string, at: Date): this {
    const open = (this.spans.get(`${groupId}/${riderId}`) ?? []).find((s) => s.left === null);
    if (open) open.left = at;
    return this;
  }

  setWaiting(groupId: string, riderIds: string[]): this {
    this.waiting.set(groupId, [...riderIds]);
    return this;
  }

  async isMember(riderId: string, groupId: string, at: Date): Promise<boolean> {
    return (this.spans.get(`${groupId}/${riderId}`) ?? []).some((s) => s.joined.getTime() <= at.getTime() && (s.left === null || at.getTime() < s.left.getTime()));
  }

  async memberSince(riderId: string, groupId: string): Promise<Date | null> {
    const spans = this.spans.get(`${groupId}/${riderId}`) ?? [];
    return spans.length === 0 ? null : spans[spans.length - 1]!.joined;
  }

  async waitingOrder(groupId: string): Promise<string[]> {
    return [...(this.waiting.get(groupId) ?? [])];
  }
}
