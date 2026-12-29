import { sql } from "kysely";
import type { Principal } from "../auth/guard.js";
import type { Executor } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { JOINED } from "./joined.js";

/**
 * Contract 0.18.308 (contract.json#supportDesk.access; owner 2026-12-25), the one rule for who may read a support
 * conversation: a Super admin every one; another staff member a free one, his own, and an ended one in which he took part
 * (had it, wrote in it or ended it). Every staff read of a ticket's words or of its ride's addresses asks here.
 */
export type AccessRow = { ticket_id: string; status: string; assigned_admin_id?: string | null; solved_by?: string | null; left_by?: string | null; worked_by?: string[] };
/** `ids`: everybody who took part; `had`: those who took it, answered it or were given it, oldest first. */
export type Staff = { ids: ReadonlySet<string>; had: readonly string[] };

const ENDED = new Set(["resolved", "closed"]);

/** Who took part in each of these tickets: one question for the whole page. */
export async function staffOf(ex: Executor, rows: readonly AccessRow[]): Promise<Map<string, Staff>> {
  const wrote = rows.length === 0 ? [] : await ex
    .selectFrom("ticket_messages")
    .select(["ticket_id", "admin_id", sql<boolean>`bool_or(auto IS NOT DISTINCT FROM ${JOINED})`.as("joined")])
    .where("ticket_id", "in", rows.map((r) => r.ticket_id))
    .where("admin_id", "is not", null)
    .groupBy(["ticket_id", "admin_id"])
    .orderBy(sql`min(n)`)
    .execute();
  return new Map(rows.map((r) => {
    const mine = wrote.filter((w) => w.ticket_id === r.ticket_id);
    const had = [...new Set([...(r.worked_by ?? []), ...mine.filter((w) => w.joined).map((w) => w.admin_id!)])];
    return [r.ticket_id, { had, ids: new Set([...had, ...mine.map((w) => w.admin_id!), ...[r.solved_by, r.left_by].filter((a): a is string => Boolean(a))]) }];
  }));
}

export function mayOpen(who: Principal, row: AccessRow, staff: Staff | undefined): boolean {
  if (who.role === "super") return true;
  if (ENDED.has(row.status)) return staff?.ids.has(who.subjectId) === true;
  return !row.assigned_admin_id || row.assigned_admin_id === who.subjectId;
}

/** The rule of mayOpen for a query on support_tickets: a search in the person's words finds only these. */
export function mayOpenSql(who: Principal) {
  if (who.role === "super") return sql<boolean>`true`;
  const me = who.subjectId;
  return sql<boolean>`(CASE WHEN support_tickets.status IN ('resolved', 'closed')
    THEN ${me} = ANY(support_tickets.worked_by) OR support_tickets.solved_by IS NOT DISTINCT FROM ${me} OR support_tickets.left_by IS NOT DISTINCT FROM ${me}
      OR EXISTS (SELECT 1 FROM ticket_messages w WHERE w.ticket_id = support_tickets.ticket_id AND w.admin_id = ${me})
    ELSE support_tickets.assigned_admin_id IS NULL OR support_tickets.assigned_admin_id = ${me} END)`;
}

/** The `details` of a refusal: who has the ticket, by first name ("holder" alone without one). */
export async function holderDetails(ex: Executor, adminId: string): Promise<string[]> {
  const name = (await ex.selectFrom("admins").select("first_name").where("admin_id", "=", adminId).executeTakeFirst())?.first_name?.trim();
  return [name ? `holder:${name}` : "holder"];
}

/** 403 ticket_held_by_other unless this staff member may open the ticket. */
export async function assertMayOpen(ex: Executor, who: Principal, row: AccessRow): Promise<void> {
  if (mayOpen(who, row, ENDED.has(row.status) ? (await staffOf(ex, [row])).get(row.ticket_id) : undefined)) return;
  if (ENDED.has(row.status)) throw new ApiError("forbidden", "This conversation has ended. Only who took part or a Super admin opens it.", { reason: "ticket_held_by_other", details: ["ended"] });
  throw new ApiError("forbidden", "Another admin works on this ticket.", { reason: "ticket_held_by_other", details: await holderDetails(ex, row.assigned_admin_id!) });
}
