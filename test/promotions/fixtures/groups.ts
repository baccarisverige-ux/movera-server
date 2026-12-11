import type { GroupMembership } from "../../../src/promotions/ports.js";

/**
 * Fixture of the GroupMembership port (src/promotions/ports.ts) as agreed with Lane C job 1: membership NOW only (the
 * current state of rider_group_members), first_matched_at kept, waiting list in line order, uses and recount asks
 * recorded. Stands in until b3.
 */
export class FixtureGroups implements GroupMembership {
  private readonly members = new Map<string, Date>();
  private readonly waiting = new Map<string, string[]>();
  readonly uses = new Map<string, { promotionName: string; active: boolean }>();
  readonly recounts: string[] = [];

  join(riderId: string, groupId: string, firstMatchedAt: Date): this {
    this.members.set(`${groupId}/${riderId}`, firstMatchedAt);
    return this;
  }

  leave(riderId: string, groupId: string): this {
    this.members.delete(`${groupId}/${riderId}`);
    return this;
  }

  setWaiting(groupId: string, riderIds: string[]): this {
    this.waiting.set(groupId, [...riderIds]);
    return this;
  }

  async isMember(riderId: string, groupId: string): Promise<boolean> {
    return this.members.has(`${groupId}/${riderId}`);
  }

  async firstMatchedAt(riderId: string, groupId: string): Promise<Date | null> {
    return this.members.get(`${groupId}/${riderId}`) ?? null;
  }

  async waitingOrder(groupId: string): Promise<string[]> {
    return [...(this.waiting.get(groupId) ?? [])];
  }

  async markUse(groupId: string, promotionId: string, promotionName: string, active: boolean): Promise<void> {
    this.uses.set(`${groupId}/${promotionId}`, { promotionName, active });
  }

  async requestRecount(groupId: string): Promise<void> {
    this.recounts.push(groupId);
  }
}
