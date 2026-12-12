import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import type { GroupMembership } from "./ports.js";

/**
 * v0.18.213 draft (owner D5: target groups are built separately as contract 0.18.210, server PR #377; "everyone" and
 * "picked riders" work now, group targeting is kept ready). The GroupMembership port over Lane C's tables
 * (rider_group_members, rider_group_uses, rider_groups). Until migration 0163 is in the database the tables do not
 * exist: then nobody is a group member (a group promotion discounts nobody) and marking / recount are no-ops. Once the
 * tables exist the same code reads them, with no change here.
 */
/** The riders in an active group now (members, not waiting); [] while Lane C's tables do not exist. For the overlap check. */
export async function groupMembers(ex: Executor, groupId: string): Promise<string[]> {
  const t = await sql<{ t: string | null }>`SELECT to_regclass('rider_group_members')::text AS t`.execute(ex);
  if (t.rows[0]?.t == null) return [];
  const r = await sql<{ rider_id: string }>`
    SELECT m.rider_id FROM rider_group_members m JOIN rider_groups g ON g.group_id = m.group_id
    WHERE m.group_id = ${groupId} AND m.state = 'member' AND g.status = 'active' ORDER BY m.rider_id`.execute(ex);
  return r.rows.map((x) => x.rider_id);
}

export function sqlGroups(ex: Executor): GroupMembership {
  let known: boolean | null = null;
  const ready = async (): Promise<boolean> => {
    if (known === null) {
      const r = await sql<{ t: string | null }>`SELECT to_regclass('rider_group_members')::text AS t`.execute(ex);
      known = r.rows[0]?.t != null;
    }
    return known;
  };
  return {
    async isMember(riderId, groupId) {
      if (!(await ready())) return false;
      const r = await sql`
        SELECT 1 FROM rider_group_members m JOIN rider_groups g ON g.group_id = m.group_id
        WHERE m.group_id = ${groupId} AND m.rider_id = ${riderId} AND m.state = 'member' AND g.status = 'active'`.execute(ex);
      return r.rows.length > 0;
    },
    async firstMatchedAt(riderId, groupId) {
      if (!(await ready())) return null;
      const r = await sql<{ first_matched_at: Date }>`SELECT first_matched_at FROM rider_group_members WHERE group_id = ${groupId} AND rider_id = ${riderId}`.execute(ex);
      return r.rows[0]?.first_matched_at ?? null;
    },
    async waitingOrder(groupId) {
      if (!(await ready())) return [];
      const r = await sql<{ rider_id: string }>`
        SELECT m.rider_id FROM rider_group_members m JOIN rider_groups g ON g.group_id = m.group_id
        WHERE m.group_id = ${groupId} AND m.state = 'waiting' AND g.status = 'active' ORDER BY m.first_matched_at, m.rider_id`.execute(ex);
      return r.rows.map((x) => x.rider_id);
    },
    async markUse(groupId, promotionId, promotionName, active) {
      if (!(await ready())) return;
      await sql`
        INSERT INTO rider_group_uses (group_id, promotion_id, promotion_name, active)
        SELECT ${groupId}, ${promotionId}, ${promotionName}, ${active} WHERE EXISTS (SELECT 1 FROM rider_groups WHERE group_id = ${groupId})
        ON CONFLICT (group_id, promotion_id) DO UPDATE SET promotion_name = EXCLUDED.promotion_name, active = EXCLUDED.active`.execute(ex);
    },
    async requestRecount(groupId) {
      if (!(await ready())) return;
      await sql`UPDATE rider_groups SET recount_state = 'requested' WHERE group_id = ${groupId} AND recount_state = 'idle'`.execute(ex);
    },
  };
}
