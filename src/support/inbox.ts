import { sql, type SelectQueryBuilder } from "kysely";
import type { Executor } from "../db/db.js";
import { cursorOf, readCursor } from "../admin/lists.js";
import { badRequest } from "../http/errors.js";
import { JOINED } from "./joined.js";

/**
 * Contract 0.18.299 (contract.json#supportDesk.staffInbox): what the staff ticket list adds to a page. Each part is one
 * question for the whole page. The order of before (longest waiting first) stays in tickets.ts.
 */
export type PersonKind = "rider" | "driver";
export type MessageRow = { message_id: string; sender: "rider" | "driver" | "support"; text: string; at: Date; n?: string; auto?: string | null; admin_name?: string | null; admin_first?: string | null };

export const messageRows = (ex: Executor) =>
  ex
    .selectFrom("ticket_messages")
    .leftJoin("admins", "admins.admin_id", "ticket_messages.admin_id")
    .select(["ticket_messages.n", "ticket_messages.auto", "ticket_messages.message_id", "ticket_messages.sender", "ticket_messages.text", "ticket_messages.at", "admins.first_name as admin_first", "admins.name as admin_name"]);

/**
 * The newest message of each of these tickets, and how many of the person's messages have no staff answer after them (an
 * automatic message is no answer: the rule of waiting_since). The line that a staff member joined is nobody's words.
 * Only what is written on the ticket: a private note or reason of the staff is in the audit log, never in ticket_messages.
 */
export async function lastWordsOf(ex: Executor, ticketIds: readonly string[]): Promise<Map<string, MessageRow & { unanswered: number }>> {
  if (ticketIds.length === 0) return new Map();
  const rows = await messageRows(ex)
    .select("ticket_messages.ticket_id")
    .select(sql<string>`(SELECT count(*) FROM ticket_messages p WHERE p.ticket_id = ticket_messages.ticket_id AND p.sender <> 'support'
      AND p.n > coalesce((SELECT max(a.n) FROM ticket_messages a WHERE a.ticket_id = ticket_messages.ticket_id AND a.sender = 'support' AND a.auto IS NULL), 0))`.as("unanswered"))
    .distinctOn("ticket_messages.ticket_id")
    .where("ticket_messages.ticket_id", "in", [...ticketIds])
    .where(sql<boolean>`ticket_messages.auto IS DISTINCT FROM ${JOINED}`)
    .orderBy("ticket_messages.ticket_id")
    .orderBy("ticket_messages.n", "desc")
    .execute();
  return new Map(rows.map((r) => [r.ticket_id, { ...r, unanswered: Number(r.unanswered) }]));
}

/** The ride of each ticket that has one: its booked time, or for a ride at once the time it was ordered; its zone and that zone's clock (0.18.317). */
export async function ridesOf(ex: Executor, tripIds: readonly (string | null)[]): Promise<Map<string, { tripId: string; startsAt: string; zoneId?: string; timeZone?: string }>> {
  const ids = [...new Set(tripIds.filter((id): id is string => id !== null))];
  if (ids.length === 0) return new Map();
  const rows = await ex.selectFrom("trips").leftJoin("zones", "zones.zone_id", "trips.zone_id").select(["trips.trip_id", "trips.zone_id", "zones.time_zone", "trips.scheduled_at", "trips.created_at"]).where("trips.trip_id", "in", ids).execute();
  return new Map(rows.map((r) => [r.trip_id, { tripId: r.trip_id, startsAt: new Date(r.scheduled_at ?? r.created_at).toISOString(), ...(r.zone_id ? { zoneId: r.zone_id } : {}), ...(r.time_zone ? { timeZone: r.time_zone } : {}) }]));
}

// The query builder's row type does not matter here: only its FROM and WHERE are used.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TicketQuery = SelectQueryBuilder<any, any, any>;

type State = "open" | "pending" | "resolved" | "closed";
export const STAGES = ["new", "ongoing", "closed"] as const;
export type Stage = (typeof STAGES)[number];
/**
 * 0.18.299 (contract.json#supportDesk.stage), the one rule for the filter, the counts and the rows: closed when it is
 * ended (status resolved or closed, one state for the staff: owner 2026-12-25); ongoing when a staff member has it, had
 * it or answered it; else new. A message of the person never changes it.
 */
export const stageOf = sql<Stage>`(CASE WHEN status IN ('resolved', 'closed') THEN 'closed'
  WHEN assigned_admin_id IS NOT NULL OR left_at IS NOT NULL OR cardinality(worked_by) > 0 OR first_reply_at IS NOT NULL THEN 'ongoing' ELSE 'new' END)`;
/** `closed` = stage closed, both stored states; `resolved` = those of them with status resolved. */
export type SideCounts = Record<State | Stage | "unread", number>;

/** The tickets of each side per state, and those with a message no staff member has answered. `query` holds the zone rule. */
export async function countsPerSide(query: TicketQuery): Promise<Record<PersonKind, SideCounts>> {
  const none = (): SideCounts => ({ open: 0, pending: 0, resolved: 0, closed: 0, unread: 0, new: 0, ongoing: 0 });
  const out = { rider: none(), driver: none() };
  const rows = (await query
    .clearSelect()
    .select([sql`(rider_id IS NOT NULL)`.as("of_rider"), "status", stageOf.as("stage"), sql`count(*)`.as("tickets"), sql`count(waiting_since)`.as("unread")])
    .where(sql<boolean>`(rider_id IS NOT NULL OR driver_id IS NOT NULL)`)
    .groupBy([sql`(rider_id IS NOT NULL)`, "status", stageOf])
    .execute()) as { of_rider: boolean; status: State; stage: Stage; tickets: string; unread: string }[];
  for (const r of rows) {
    const side = out[r.of_rider ? "rider" : "driver"];
    side[r.stage] += Number(r.tickets);
    if (r.status !== "closed") side[r.status] += Number(r.tickets);
    side.unread += Number(r.unread);
  }
  return out;
}

/** L-TICKET-TWICE-TOPIC: the topics that are safety. */
export const SAFETY_TOPICS: readonly string[] = ["safety"];
/** An open or pending safety ticket stands above every other one in order=newest (owner 2026-12-25). */
const ON_TOP = sql<boolean>`(category = ANY(${SAFETY_TOPICS}::text[]) AND status IN ('open', 'pending'))`;

/**
 * order=newest: the open safety tickets, then the rest; in each the newest message first (last_message_at, then the id).
 * The cursor is n1|at|id in the safety part, n0|at|id in the rest; one of the other order is refused.
 */
export async function newestPage<T extends { ticket_id: string; last_message_at: Date }>(query: TicketQuery, cursor: string | undefined, limit: number): Promise<{ page: T[]; nextCursor: string | null }> {
  let q = query;
  if (cursor !== undefined) {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    if (!isNewestCursor(cursor)) throw badRequest("The cursor is of another order.", "invalid_cursor");
    const c = readCursor(Buffer.from(raw.slice(3)).toString("base64url"));
    q = q.where(sql<boolean>`(${ON_TOP}, last_message_at, ticket_id) < (${raw.startsWith("n1|")}, ${c.at}, ${c.id})`);
  }
  const rows = (await q.select(ON_TOP.as("on_top")).orderBy(ON_TOP, "desc").orderBy("last_message_at", "desc").orderBy("ticket_id", "desc").limit(limit + 1).execute()) as (T & { on_top: boolean })[];
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const next = rows.length > limit && last ? Buffer.from(`n${last.on_top ? 1 : 0}|${Buffer.from(cursorOf(last.last_message_at, last.ticket_id), "base64url").toString("utf8")}`).toString("base64url") : null;
  return { page, nextCursor: next };
}
/** Is this a cursor of order=newest? The order of before refuses it. */
export const isNewestCursor = (cursor: string): boolean => /^n[01]\|/.test(Buffer.from(cursor, "base64url").toString("utf8"));
