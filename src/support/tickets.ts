import { LIMITED_SUPPORT, moderationOf } from "../auth/limitedSession.js";
import { riderBlocked } from "../riders/moderation.js";
import { sql } from "kysely";
import type { Principal } from "../auth/guard.js";
import { contract } from "../contract/contract.js";
import type { Executor, Trx } from "../db/db.js";
import type { AiState } from "../db/schema/support.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { newId } from "../ids.js";
import { audit } from "../admin/audit.js";
import { cursorOf, readCursor } from "../admin/lists.js";
import { firstPageTotal, totalAfterPage, withTotal } from "../admin/listTotal.js";
import { permissionsOf, isAdminRole } from "../admin/permissions.js";
import * as desk from "./desk.js";
import { CLAIM_OVER, givenTo } from "./claims.js";
import { pokeAlerts } from "../alerts/detector.js";
import { pushSupportAnswer } from "./answerPush.js";
import { type Answer, AI_HANDED, AI_MESSAGE, aiHas, aiStarts, callStaff, aiStateFor, handOver, heChose, heWrote } from "./ai/flow.js";
import { AI_NAME } from "./ai/words.js";
import { greet, sendAuto, unreadForPerson } from "./autoMessages.js";
import { assertMayOpen, holderDetails, mayOpen, mayOpenSql, type Staff, staffOf } from "./access.js";
import { historyOf } from "./history.js";
import { join } from "./joined.js";
import { moveraNotice } from "./moveraMessage.js";
import { countsPerSide, isNewestCursor, lastWordsOf, messageRows, type MessageRow, newestPage, type PersonKind, ridesOf, SAFETY_TOPICS, type Stage, stageOf } from "./inbox.js";

/**
 * Support tickets (contract v0.9.0 §16, contract.json#support; owner, 2026-10-27): the rider and driver apps open
 * them (ride disputes, help requests), Admin › Support lists and answers them, the app reads the answers.
 */

const SUPPORT = (contract as unknown as { support: { categories: string[]; replyStatuses: string[] } }).support;
export const TICKET_CATEGORIES: readonly string[] = SUPPORT.categories;

type Who = { actor: "rider" | "driver"; subjectId: string };
type TicketRow = {
  ticket_id: string;
  /** v0.18.9: admin = an internal case an admin opened for the trip's rider or driver (contract.json#onTrip.adminTrip.new.case). */
  opened_by: "rider" | "driver" | "admin";
  /** v0.18.9 owner rule 16: an admin-opened case the person sees (absent on old rows = false). */
  visible_to_person?: boolean;
  /** v0.18.202 (migration 0157): movera = a Movera message to a driver (contract.json#driverNoticeGroups.moveraSend). */
  origin?: "person" | "movera";
  rider_id: string | null;
  driver_id: string | null;
  trip_id: string | null;
  zone_id: string | null;
  category: string;
  subject: string;
  status: "open" | "pending" | "resolved" | "closed";
  priority: "low" | "normal" | "high" | "urgent";
  created_at: Date;
  updated_at: Date;
  last_message_at: Date;
  /** v0.18.15 support desk (migration 0049). */
  assigned_admin_id?: string | null;
  solved_by?: string | null;
  solved_at?: Date | null;
  incident_id?: string | null;
  first_reply_at?: Date | null;
  country?: string | null;
  feedback_text?: string | null;
  feedback_at?: Date | null;
  /** v0.18.112 BQ-A04 (migration 0112, desk.refreshWaiting). */
  waiting_since?: Date | null;
  /** v0.18.231 (migration 0216). */
  worked_by?: string[];
  taken_at?: Date | null;
  feedback_stars?: number | null;
  person_read_n?: string;
  /** 0.18.323 (migration 0251, ai/flow.ts): who has it, the AI or a person. */
  ai_state?: AiState | null;
  handed_at?: Date | null;
  handed_reason?: string | null;
  ai_danger?: boolean;
  /** v0.18.299: inbox.ts stageOf, the staff's reads only. */
  stage?: Stage;
};

/** v0.18.15: `person` = the rider's / driver's own view (support names = first name only, QO-2); `extra` = admin desk fields. */
export function ticketView(row: TicketRow, messages?: readonly MessageRow[], opts: { person?: boolean; unread?: boolean; extra?: Record<string, unknown> | undefined; last?: MessageRow | undefined; toPerson?: boolean } = {}) {
  // v0.18.18 (owner "Real name from Team"): the first name set in Team; never an e-mail. The person's apps fall back
  // to the first word of the name only when it is not an e-mail (older accounts).
  // Checker LOW4: without a first name the apps show only "Movera Support" (no word of the old name).
  const aiState = aiStateFor(row, opts.person === true || opts.toPerson === true);
  const nameOf = (m: MessageRow) => m.admin_first || undefined;
  const messageView = (m: MessageRow) => {
    const name = m.sender === "support" ? nameOf(m) : undefined;
    // 0.18.323: the AI has no staff member; its name stands where his would.
    const ofAi = (m.auto === AI_MESSAGE || m.auto === AI_HANDED) && (opts.person || opts.toPerson);
    return { messageId: m.message_id, from: m.sender, text: m.text, at: m.at.toISOString(), ...(m.auto ? { auto: m.auto } : {}), ...(name ? { adminName: name, ...(opts.person || opts.toPerson ? { supportName: name } : {}) } : {}), ...(ofAi ? { supportName: AI_NAME } : {}) };
  };
  return {
    ticketId: row.ticket_id,
    ...(row.trip_id ? { tripId: row.trip_id } : {}),
    openedBy: row.opened_by,
    ...(row.rider_id ? { riderId: row.rider_id } : {}),
    ...(row.driver_id ? { driverId: row.driver_id } : {}),
    category: row.category,
    subject: row.subject,
    status: row.status,
    priority: row.priority,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    ...(row.zone_id ? { zoneId: row.zone_id } : {}),
    lastMessageAt: row.last_message_at.toISOString(),
    ...(row.opened_by === "admin" ? { visibleToPerson: row.visible_to_person === true } : {}),
    origin: row.origin ?? "person",
    // v0.18.202: admin views only: the person wrote last and no support message came after (desk.refreshWaiting).
    ...(opts.person ? {} : { unreadForAdmin: row.waiting_since != null }),
    ...(row.stage ? { stage: row.stage } : {}),
    // 0.18.323 (contract.json#supportDesk.aiFirst.state): absent = a person's from the start. Why it was handed over: staff only.
    ...(aiState ? { aiState } : {}),
    ...(row.handed_at && !opts.person && !opts.toPerson ? { handedAt: row.handed_at.toISOString(), handedReason: row.handed_reason } : {}),
    // v0.18.231 (personUnread): the person's own views only.
    ...(opts.unread === undefined ? {} : { unread: opts.unread }),
    ...(messages ? { messages: messages.map(messageView) } : {}),
    // The newest message, as one item of `messages`: the staff list (v0.18.299) and the person's own list (v0.18.268).
    ...(opts.last ? { lastMessage: messageView(opts.last) } : {}),
    // v0.18.231: text is "" when the person gave only stars (older admins read it).
    ...(row.feedback_at ? { feedback: { ...(row.feedback_stars ? { stars: row.feedback_stars } : {}), text: row.feedback_text ?? "", at: row.feedback_at.toISOString() } } : {}),
    ...(opts.extra ?? {}),
  };
}

async function messagesOf(ex: Executor, ticketId: string): Promise<MessageRow[]> {
  return messageRows(ex).where("ticket_messages.ticket_id", "=", ticketId).orderBy("ticket_messages.n").execute();
}

/** Plan job 19: how long the same ticket sent again (with another key) gives the first one back. */
const SAME_TICKET_MS = 60_000;

/**
 * Plan job 19, the safety net against double tickets: the person's ticket about the same ride (or none) with the same
 * topic, subject and first message, made in the last 60 seconds and not solved or closed (those take no more messages).
 * The lock makes two sends at the same moment wait for each other.
 * L-TICKET-TWICE-TOPIC (SAFETY_TOPICS): a safety ticket is never given back: every safety send is its own ticket.
 */
async function sameTicketJustOpened(trx: Trx, who: Who, body: { tripId?: string; category: string; subject: string; text: string }, now: Date): Promise<string | undefined> {
  if (SAFETY_TOPICS.includes(body.category)) return undefined;
  await sql`SELECT pg_advisory_xact_lock(hashtext(${`support_ticket:${who.actor}:${who.subjectId}`}))`.execute(trx);
  const same = await trx
    .selectFrom("support_tickets as t")
    .select("t.ticket_id")
    .where("t.opened_by", "=", who.actor)
    .where(who.actor === "rider" ? "t.rider_id" : "t.driver_id", "=", who.subjectId)
    .where("t.trip_id", body.tripId ? "=" : "is", body.tripId ?? null)
    .where("t.category", "=", body.category)
    .where("t.subject", "=", body.subject)
    .where("t.status", "in", ["open", "pending"])
    .where("t.created_at", ">", new Date(now.getTime() - SAME_TICKET_MS))
    .where(sql<boolean>`(SELECT m.text FROM ticket_messages m WHERE m.ticket_id = t.ticket_id ORDER BY m.n LIMIT 1) = ${body.text}`)
    .orderBy("t.created_at")
    .limit(1)
    .executeTakeFirst();
  return same?.ticket_id;
}

const DAY_MS = 24 * 3_600_000;
/**
 * v0.18.231 (contract.json#riderModeration.limitedSession.limits): tighter for a blocked rider, over all their phones:
 * so many open or pending tickets (Movera's own do not count) and so many messages in 24 hours, a ticket's first text
 * included. The lock makes two sends at the same moment wait for each other.
 */
async function limitedSupport(trx: Trx, who: Who, now: Date, { newTicket }: { newTicket: boolean }): Promise<void> {
  if (who.actor !== "rider" || !riderBlocked(await moderationOf(trx, who.subjectId), now)) return;
  await sql`SELECT pg_advisory_xact_lock(hashtext(${`support_limited:${who.subjectId}`}))`.execute(trx);
  if (newTicket) {
    const open = await trx.selectFrom("support_tickets").select("ticket_id").where("rider_id", "=", who.subjectId).where("opened_by", "=", "rider").where("origin", "=", "person").where("status", "in", ["open", "pending"]).limit(LIMITED_SUPPORT.maxOpenTickets).execute();
    if (open.length >= LIMITED_SUPPORT.maxOpenTickets) throw new ApiError("conflict", "You already have open conversations with support. Write in one of them.", { reason: "support_ticket_limit" });
  }
  const sent = await trx
    .selectFrom("ticket_messages as m")
    .innerJoin("support_tickets as t", "t.ticket_id", "m.ticket_id")
    .select("m.at")
    .where("t.rider_id", "=", who.subjectId)
    .where("m.sender", "=", "rider")
    .where("m.at", ">", new Date(now.getTime() - DAY_MS))
    .orderBy("m.at", "desc")
    .limit(LIMITED_SUPPORT.messagesPerDay)
    .execute();
  const oldest = sent[LIMITED_SUPPORT.messagesPerDay - 1];
  if (oldest === undefined) return;
  throw new ApiError("rate_limited", "You have sent many messages today. Please wait for support's answer.", { reason: "support_message_limit", retryAfterSeconds: Math.max(1, Math.ceil((oldest.at.getTime() + DAY_MS - now.getTime()) / 1000)) });
}

/** POST /support/tickets: a rider or driver opens a ticket; the text is its first message. */
export async function openTicket(trx: Trx, who: Who, body: { tripId?: string; category: string; subject: string; text: string }, now: Date) {
  if (!TICKET_CATEGORIES.includes(body.category)) throw badRequest(`Unknown category ${body.category}.`, "invalid_ticket_category");
  let zoneId: string | null = null;
  if (body.tripId) {
    const trip = await trx.selectFrom("trips").select(["rider_id", "driver_id", "zone_id"]).where("trip_id", "=", body.tripId).executeTakeFirst();
    const own = trip && (who.actor === "rider" ? trip.rider_id === who.subjectId : trip.driver_id === who.subjectId);
    if (!own) throw notFound("No such trip.", "trip_not_found");
    zoneId = trip.zone_id;
  } else if (who.actor === "driver") {
    const driver = await trx.selectFrom("drivers").select("zone_ids").where("driver_id", "=", who.subjectId).executeTakeFirst();
    zoneId = driver?.zone_ids[0] ?? null;
  } else {
    const last = await trx.selectFrom("trips").select("zone_id").where("rider_id", "=", who.subjectId).orderBy("created_at", "desc").limit(1).executeTakeFirst();
    zoneId = last?.zone_id ?? null;
  }
  const same = await sameTicketJustOpened(trx, who, body, now);
  if (same) return ownTicket(trx, who, same, now);
  await limitedSupport(trx, who, now, { newTicket: true });
  const country = await desk.personCountry(trx, who);
  await desk.assertTopicOn(trx, zoneId, body.category, country);
  const ticketCountry = (await desk.countryOfZone(trx, zoneId)) ?? country;
  // 0.18.323: the AI answers first where it is on; then nobody of the staff gets it, waits or is called before the hand-over.
  const ai = await aiStarts(trx, who, { ...body, country: ticketCountry }, now);
  const assignee = ai.begin ? null : await desk.autoAssignee(trx, zoneId, body.category, country, (role) => (isAdminRole(role) ? permissionsOf(role) : []));
  const ticketId = newId("tkt", now.getTime());
  const row = await trx
    .insertInto("support_tickets")
    .values({
      ticket_id: ticketId,
      opened_by: who.actor,
      rider_id: who.actor === "rider" ? who.subjectId : null,
      driver_id: who.actor === "driver" ? who.subjectId : null,
      trip_id: body.tripId ?? null,
      zone_id: zoneId,
      country: ticketCountry,
      category: body.category,
      subject: body.subject,
      // A ride dispute or a safety question is looked at first.
      priority: SAFETY_TOPICS.includes(body.category) ? "high" : "normal",
      ...(assignee ? givenTo(assignee, now) : {}),
      created_at: now,
      updated_at: now,
      last_message_at: now,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const first = await trx.insertInto("ticket_messages").values({ message_id: newId("tmg", now.getTime()), ticket_id: ticketId, sender: who.actor, admin_id: null, text: body.text, at: now }).returning("n").executeTakeFirstOrThrow();
  if (ai.begin) {
    await ai.begin(row as TicketRow, first.n);
    return ownTicket(trx, who, ticketId, now);
  }
  if (assignee) await audit(trx, { adminId: null, action: "ticket.assign", targetType: "ticket", targetId: ticketId, zoneId, detail: { before: null, after: assignee, reason: "topic" }, at: now });
  await ai.number?.(row as TicketRow);
  await sendAuto(trx, row as TicketRow, "person_wrote", now);
  await desk.refreshWaiting(trx, ticketId);
  // v0.18.23: the "Support ticket waiting" admin alert at once.
  await pokeAlerts(trx, now);
  return ownTicket(trx, who, ticketId, now);
}

const ownColumn = (who: Who) => (who.actor === "rider" ? "rider_id" : "driver_id");

/** GET /support/tickets: the person's own tickets, newest change first. */
export async function ownTickets(ex: Executor, who: Who, input: { cursor?: string; limit: number; status?: string }) {
  // v0.18.9: cases an admin opened are internal; the person does not see them.
  let q = ex.selectFrom("support_tickets").selectAll().select(unreadForPerson.as("unread")).where(ownColumn(who), "=", who.subjectId).where((eb) => eb.or([eb("opened_by", "!=", "admin"), eb("visible_to_person", "=", true)]));
  if (input.status) q = q.where("status", "=", input.status as TicketRow["status"]);
  if (input.cursor) {
    const c = readCursor(input.cursor);
    q = q.where(sql<boolean>`(updated_at, ticket_id) < (${c.at}, ${c.id})`);
  }
  const rows = await q.orderBy("updated_at", "desc").orderBy("ticket_id", "desc").limit(input.limit + 1).execute();
  const page = rows.slice(0, input.limit);
  const last = page[page.length - 1];
  const words = await lastWordsOf(ex, page.map((r) => r.ticket_id));
  return { items: page.map((r) => ticketView(r as TicketRow, undefined, { unread: r.unread === true, last: words.get(r.ticket_id), toPerson: true })), nextCursor: rows.length > input.limit && last ? cursorOf(last.updated_at, last.ticket_id) : null };
}

/** GET /support/tickets/{ticketId}: one own ticket with the messages (the admins' answers included). */
export async function ownTicket(ex: Executor, who: Who, ticketId: string, now: Date = new Date(), preview = false) {
  const row = await ex.selectFrom("support_tickets").selectAll().where("ticket_id", "=", ticketId).where(ownColumn(who), "=", who.subjectId).where((eb) => eb.or([eb("opened_by", "!=", "admin"), eb("visible_to_person", "=", true)])).executeTakeFirst();
  if (row === undefined) throw notFound("No such ticket.", "ticket_not_found");
  // v0.18.202 (contract.json#driverNoticeGroups.moveraSend.readOnOpen): opening the ticket reads its notices.
  await ex.updateTable("notifications").set({ read_at: now }).where("audience", "=", who.actor).where("subject_id", "=", who.subjectId).where("read_at", "is", null).where(sql<boolean>`data->>'ticketId' = ${ticketId}`).execute();
  const messages = await messagesOf(ex, ticketId);
  // v0.18.231 (personUnread): read up to the newest message in this answer; written only when it moves.
  const newest = messages.at(-1)?.n;
  // An admin's preview of the app only looks.
  if (newest !== undefined && !preview) await ex.updateTable("support_tickets").set({ person_read_n: newest }).where("ticket_id", "=", ticketId).where("person_read_n", "<", newest).execute();
  return ticketView(row as TicketRow, messages, { person: true, unread: false });
}

/** v0.18.15 (owner QO-1, chat-style): the person writes on their own ticket; it is open again for the desk. */
export async function writeOwnTicket(trx: Trx, who: Who, ticketId: string, text: string, now: Date) {
  const row = await trx.selectFrom("support_tickets").selectAll().where("ticket_id", "=", ticketId).where(ownColumn(who), "=", who.subjectId).where((eb) => eb.or([eb("opened_by", "!=", "admin"), eb("visible_to_person", "=", true)])).forUpdate().executeTakeFirst();
  if (row === undefined) throw notFound("No such ticket.", "ticket_not_found");
  if (row.status === "closed") throw new ApiError("invalid_transition", "This ticket is closed.", { reason: "ticket_closed" });
  // Owner 2026-11-02 "Can't write": a solved ticket takes no more messages; the person opens a new ticket.
  if (row.status === "resolved") throw new ApiError("invalid_transition", "This ticket is solved. Open a new ticket.", { reason: "ticket_solved" });
  await limitedSupport(trx, who, now, { newTicket: false });
  const { n } = await trx.insertInto("ticket_messages").values({ message_id: newId("tmg", now.getTime()), ticket_id: ticketId, sender: who.actor, admin_id: null, text, at: now }).returning("n").executeTakeFirstOrThrow();
  await trx.updateTable("support_tickets").set({ status: "open", updated_at: now, last_message_at: now }).where("ticket_id", "=", ticketId).execute();
  if (aiHas(row.ai_state)) {
    await heWrote(trx, row, n, text, now);
    return ownTicket(trx, who, ticketId, now);
  }
  await desk.refreshWaiting(trx, ticketId);
  // Plan job 19: the alert sweep at once, as for a new ticket (who is alerted does not change).
  await pokeAlerts(trx, now);
  return ownTicket(trx, who, ticketId);
}

/** 0.18.323 (contract.json#supportDesk.aiFirst.solvedCall): his answer to the server's open question. */
export async function answerSolved(trx: Trx, who: Who, ticketId: string, answer: Answer, now: Date) {
  const row = await trx.selectFrom("support_tickets").selectAll().where("ticket_id", "=", ticketId).where(ownColumn(who), "=", who.subjectId).where((eb) => eb.or([eb("opened_by", "!=", "admin"), eb("visible_to_person", "=", true)])).forUpdate().executeTakeFirst();
  if (row === undefined) throw notFound("No such ticket.", "ticket_not_found");
  await heChose(trx, row, answer, now);
  return ownTicket(trx, who, ticketId, now);
}

/** v0.18.231 (contract.json#supportDesk.feedback): stars and / or a comment, once, when the conversation is over. */
export async function giveFeedback(trx: Trx, who: Who, ticketId: string, given: { stars?: number | undefined; text?: string | undefined }, now: Date) {
  const row = await trx.selectFrom("support_tickets").selectAll().where("ticket_id", "=", ticketId).where(ownColumn(who), "=", who.subjectId).where((eb) => eb.or([eb("opened_by", "!=", "admin"), eb("visible_to_person", "=", true)])).forUpdate().executeTakeFirst();
  if (row === undefined) throw notFound("No such ticket.", "ticket_not_found");
  if (row.status !== "resolved" && row.status !== "closed") throw new ApiError("invalid_transition", "This ticket is not solved yet.", { reason: "ticket_not_solved" });
  if (row.feedback_at) throw new ApiError("invalid_transition", "You already rated this conversation.", { reason: "feedback_given" });
  await trx.updateTable("support_tickets").set({ feedback_text: given.text?.trim() ?? "", feedback_stars: given.stars ?? null, feedback_at: now }).where("ticket_id", "=", ticketId).execute();
  return ownTicket(trx, who, ticketId);
}

/** contract v0.13.0 §22: an admin sees tickets of their zones; a ticket without a zone only a Super admin ("*"). */
/** Owner 2026-11-03: a ticket without zone belongs to its country's team (the country from the phone prefix). */
/** S4 B1.33: the same helper decides assign and auto-sort (desk.coversTicket). */
async function inScope(ex: Executor, who: Principal, zoneId: string | null, country: string | null): Promise<boolean> {
  return desk.coversTicket(ex, who.zones, zoneId, country);
}

export async function adminTickets(ex: Executor, who: Principal, input: { cursor?: string; limit: number; status?: string[]; priority?: string; tripId?: string; riderId?: string; driverId?: string; q?: string; assignedTo?: string; total?: boolean; origin?: "person" | "movera"; order?: "waiting" | "newest"; personKind?: PersonKind; stage?: Stage[]; counts?: boolean }, now: Date = new Date()) {
  let q = ex.selectFrom("support_tickets").selectAll().select(stageOf.as("stage"));
  if (input.origin) q = q.where("origin", "=", input.origin);
  // v0.18.15: me | none | an admin id.
  if (input.assignedTo === "none") q = q.where("assigned_admin_id", "is", null);
  else if (input.assignedTo) q = q.where("assigned_admin_id", "=", input.assignedTo === "me" ? who.subjectId : input.assignedTo);
  if (!who.zones.includes("*")) {
    // Owner 2026-11-03: zone-less tickets of the countries the admin has zones in.
    const countries = who.zones.length ? [...new Set((await ex.selectFrom("zones").select("country").where("zone_id", "in", who.zones).execute()).map((z) => z.country).filter((c): c is string => Boolean(c)))] : [];
    q = q.where((eb) => eb.or([eb("zone_id", "in", who.zones.length ? who.zones : ["-"]), eb.and([eb("zone_id", "is", null), eb(sql<string>`coalesce(country, ${desk.SUPPORT_FALLBACK_COUNTRY})`, "in", countries.length ? countries : ["-"])]),
      // v0.18.231 (supportDesk.fallbackCountry): a Super admin sees a ticket of no country under every country filter.
      ...(who.role === "super" ? [eb.and([eb("zone_id", "is", null), eb("country", "is", null)])] : [])]));
  }
  if (input.priority) q = q.where("priority", "=", input.priority as TicketRow["priority"]);
  if (input.tripId) q = q.where("trip_id", "=", input.tripId);
  if (input.riderId) q = q.where("rider_id", "=", input.riderId);
  if (input.driverId) q = q.where("driver_id", "=", input.driverId);
  if (input.q) {
    const like = `%${input.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    q = q.where((eb) => eb.or([eb.and([eb("subject", "ilike", like), mayOpenSql(who)]), eb("ticket_id", "=", input.q!), eb("trip_id", "=", input.q!)]));
  }
  // v0.18.299: the chips count under every filter but the three they stand for.
  const forChips = q;
  if (input.status?.length) q = q.where("status", "in", input.status as TicketRow["status"][]);
  if (input.stage?.length) q = q.where(stageOf, "in", input.stage);
  // The side of the person the ticket belongs to, whoever opened it.
  if (input.personKind === "rider") q = q.where("rider_id", "is not", null);
  if (input.personKind === "driver") q = q.where("rider_id", "is", null).where("driver_id", "is not", null);
  // L78-S (v0.18.78 adminListFilters.total).
  const filtered = q;
  // v0.18.112 BQ-A04 (contract.json#supportDesk.inboxOrder): part 1 = the waiting tickets, waiting_since oldest first
  // (partial index support_tickets_waiting, migration 0112); part 2 = every other ticket, updated_at newest first (the
  // old order, index support_tickets_list). One cursor carries the place: "w|at|id" in part 1, the old form in part 2.
  const newest = input.order === "newest";
  const place: InboxPlace = input.cursor && !newest ? readInboxCursor(input.cursor) : { part: 1 };
  const waiting = () => {
    let w = q.where("waiting_since", "is not", null);
    if (place.part === 1 && place.after) w = w.where(sql<boolean>`(waiting_since, ticket_id) > (${place.after.at}, ${place.after.id})`);
    return w.orderBy("waiting_since", "asc").orderBy("ticket_id", "asc");
  };
  const others = () => {
    let o = q.where("waiting_since", "is", null);
    if (place.part === 2 && place.after) o = o.where(sql<boolean>`(updated_at, ticket_id) < (${place.after.at}, ${place.after.id})`);
    return o.orderBy("updated_at", "desc").orderBy("ticket_id", "desc");
  };
  const reading = newest ? newestPage<TicketRow>(q, input.cursor, input.limit) : (async () => {
    const first = place.part === 1 ? await waiting().limit(input.limit + 1).execute() : [];
    if (first.length > input.limit) {
      const page = first.slice(0, input.limit);
      const last = page[page.length - 1]!;
      return { page, nextCursor: inboxCursor(1, last.waiting_since!, last.ticket_id) };
    }
    const room = input.limit - first.length;
    const second = await others().limit(room + 1).execute();
    const page = [...first, ...second.slice(0, room)];
    if (second.length <= room) return { page, nextCursor: null };
    const last = page[page.length - 1];
    // A full page of waiting tickets that ends exactly at the end of part 1: the next page starts part 2.
    const nextCursor = !last ? null : last.waiting_since ? inboxCursor(1, last.waiting_since, last.ticket_id) : cursorOf(last.updated_at, last.ticket_id);
    return { page, nextCursor };
  })();
  // The page asked first; the count follows it (L78-S, listTotal.ts).
  const counting = firstPageTotal(ex, filtered, input);
  const { page, nextCursor } = await reading;
  const staff = await staffOf(ex, page as TicketRow[]);
  const extras = await desk.deskExtras(ex, page as TicketRow[], now, staff);
  const words = await lastWordsOf(ex, page.map((r) => r.ticket_id));
  const rides = await ridesOf(ex, page.map((r) => r.trip_id));
  const counts = input.counts && !input.cursor ? await countsPerSide(forChips) : undefined;
  const items = page.map((r) => {
    const last = words.get(r.ticket_id);
    const trip = r.trip_id ? rides.get(r.trip_id) : undefined;
    // unreadCountForAdmin is above 0 exactly when unreadForAdmin is true: a ticket that is not open waits for nobody.
    return staffView(who, r as TicketRow, staff, { extra: { ...extras.get(r.ticket_id), unreadCountForAdmin: r.waiting_since ? (last?.unanswered ?? 0) : 0, ...(trip ? { trip } : {}) }, last });
  });
  return withTotal({ items, nextCursor, ...(counts ? { counts } : {}) }, await totalAfterPage(counting));
}

/**
 * v0.18.308 (contract.json#supportDesk.access): a ticket as this staff member may see it. One he may not open keeps who,
 * what and who has it, and leaves out everything anybody wrote on it.
 */
function staffView(who: Principal, row: TicketRow, staff: ReadonlyMap<string, Staff>, parts: { messages?: MessageRow[]; last?: MessageRow | undefined; extra: Record<string, unknown> }) {
  const canOpen = mayOpen(who, row, staff.get(row.ticket_id));
  const extra = { ...parts.extra, canOpen };
  return canOpen ? ticketView(row, parts.messages, { extra, last: parts.last }) : ticketView({ ...row, subject: "", feedback_text: null }, undefined, { extra });
}

/** v0.18.112: the inbox cursor; a part-2 cursor is the old admin-list form, so a cursor made before 0.18.112 still reads. */
function inboxCursor(part: 1, at: Date, id: string): string {
  return Buffer.from(`w${part}|${at.toISOString()}|${id}`).toString("base64url");
}
type InboxPlace = { part: 1 | 2; after?: { at: Date; id: string } };
function readInboxCursor(cursor: string): InboxPlace {
  if (isNewestCursor(cursor)) throw badRequest("The cursor is of another order.", "invalid_cursor");
  const raw = Buffer.from(cursor, "base64url").toString("utf8");
  if (raw.startsWith("w1|")) return { part: 1, after: readCursor(Buffer.from(raw.slice(3)).toString("base64url")) };
  return { part: 2, after: readCursor(cursor) };
}

async function ticketForAdmin(ex: Executor, who: Principal, ticketId: string, lock = false): Promise<TicketRow> {
  let q = ex.selectFrom("support_tickets").selectAll().select(stageOf.as("stage")).where("ticket_id", "=", ticketId);
  if (lock) q = q.forUpdate();
  const row = await q.executeTakeFirst();
  if (row === undefined) throw notFound("No such ticket.", "ticket_not_found");
  if (!(await inScope(ex, who, row.zone_id, row.country ?? null))) throw new ApiError("forbidden", "This zone is outside your scope.", { reason: "zone_out_of_scope" });
  return row as TicketRow;
}

/** The ticket for a staff member who may open it: in his zones, and his to open (support/access.ts). Every staff read starts here. */
export async function ticketToOpen(ex: Executor, who: Principal, ticketId: string): Promise<TicketRow> {
  const row = await ticketForAdmin(ex, who, ticketId);
  await assertMayOpen(ex, who, row);
  return row;
}

export async function adminTicket(ex: Executor, who: Principal, ticketId: string, now: Date = new Date()) {
  await ticketToOpen(ex, who, ticketId);
  return afterCommand(ex, who, ticketId, now);
}

/** The answer of a command: the ticket, or its row in the list when it is now a colleague's (assign). */
async function afterCommand(ex: Executor, who: Principal, ticketId: string, now: Date) {
  const row = await ticketForAdmin(ex, who, ticketId);
  const staff = await staffOf(ex, [row]);
  const extra = (await desk.deskExtras(ex, [row], now, staff)).get(ticketId)!;
  if (!mayOpen(who, row, staff.get(ticketId))) return staffView(who, row, staff, { extra });
  const { history, endedBy, notes } = await historyOf(ex, row);
  return staffView(who, row, staff, { messages: await messagesOf(ex, ticketId), extra: { ...extra, history, notes, ...("endedBy" in extra ? { endedBy: row.solved_at ? extra["endedBy"] : endedBy } : {}) } });
}

/** v0.18.15: Admin › Support claim | assign | topic | waiting | solve | note | reopen | case (contract.json#supportDesk.adminCommands). */
export type DeskCommand =
  | { verb: "claim" }
  | { verb: "leave" }
  | { verb: "assign"; adminId: string | null; reason: string }
  | { verb: "topic"; category: string }
  | { verb: "waiting"; waiting: boolean }
  | { verb: "solve"; note?: string | undefined }
  | { verb: "note"; note: string }
  | { verb: "finish"; text?: string | undefined }
  | { verb: "reopen"; reason: string }
  | { verb: "case"; reason: string };

/** Owner 2026-11-02 "Never" + "Leave ticket": a claimed ticket is the claimer's alone until he leaves or solves it. */
async function assertMine(ex: Executor, who: Principal, row: TicketRow): Promise<void> {
  if (row.assigned_admin_id && row.assigned_admin_id !== who.subjectId) throw new ApiError("conflict", "Another admin works on this ticket.", { reason: "ticket_not_yours", details: await holderDetails(ex, row.assigned_admin_id) });
  // v0.18.308: an ended one only by who may open it.
  await assertMayOpen(ex, who, row);
}

const TAKES_FROM_AI: ReadonlySet<DeskCommand["verb"]> = new Set(["claim", "assign", "waiting", "solve", "finish"]);

export async function adminDeskCommand(trx: Trx, who: Principal, ticketId: string, command: DeskCommand, now: Date) {
  const row = await ticketForAdmin(trx, who, ticketId, true);
  if (command.verb !== "claim" && command.verb !== "leave") await assertMine(trx, who, row);
  // 0.18.323: a staff member who takes it or ends it ends the AI's part first.
  if (command.verb === "reopen" || (aiHas(row.ai_state) && TAKES_FROM_AI.has(command.verb))) await handOver(trx, row, "staff", now);
  const r = { ...row, country: row.country ?? null, assigned_admin_id: row.assigned_admin_id ?? null, incident_id: row.incident_id ?? null };
  switch (command.verb) {
    case "claim":
      await desk.claim(trx, who, r, now);
      await join(trx, row, who.subjectId, now);
      if ((await greet(trx, row, who.subjectId, now)) > 0) await pushSupportAnswer(trx, row, now);
      break;
    case "finish": await finishTicket(trx, who, row, command.text, now); break;
    // v0.18.231: free again, so the team hears of it at once.
    case "leave": await desk.leave(trx, who, r, now); await pokeAlerts(trx, now); break;
    case "assign":
      await desk.assign(trx, who, r, command, now, (role) => (isAdminRole(role) ? permissionsOf(role) : []));
      if (command.adminId === null) await pokeAlerts(trx, now);
      else await join(trx, row, command.adminId, now);
      break;
    case "topic":
      await desk.setTopic(trx, who, r, command.category, now);
      // 0.18.323: Safety calls staff also while the AI has it.
      if (aiHas(row.ai_state) && SAFETY_TOPICS.includes(command.category)) await callStaff(trx, { ...row, category: command.category }, now);
      break;
    case "waiting": await desk.setWaiting(trx, who, r, command.waiting, now); break;
    case "solve": await desk.solve(trx, who, r, command.note, now); break;
    case "note": await desk.saveNote(trx, who, r, command.note, now); break;
    // v0.18.202 (moveraSend.reopen): an open or pending movera ticket: nothing to do.
    case "reopen":
      if (row.origin === "movera" && (row.status === "open" || row.status === "pending")) break;
      await desk.reopen(trx, who, r, command.reason, now);
      // v0.18.299: the staff's own `reopened` message, when it is on.
      if ((await sendAuto(trx, row, "reopened", now)) > 0) await pushSupportAnswer(trx, row, now);
      break;
    case "case": await desk.openCase(trx, who, r, command.reason, now); break;
  }
  return afterCommand(trx, who, ticketId, now);
}

/**
 * A staff member's answer on the ticket; just before it the line that he joined, and his first one here greets the person.
 * v0.18.308: an answer to a free ticket takes it (the ticket's row is locked: of two at once the second is refused).
 */
async function writeAnswer(trx: Trx, who: Principal, row: TicketRow, text: string, now: Date): Promise<void> {
  if (!row.assigned_admin_id) {
    await trx.updateTable("support_tickets").set(givenTo(who.subjectId, now)).where("ticket_id", "=", row.ticket_id).execute();
    await audit(trx, { adminId: who.subjectId, action: "ticket.claim", targetType: "ticket", targetId: row.ticket_id, zoneId: row.zone_id, detail: { by: "answer" }, at: now });
  }
  await join(trx, row, who.subjectId, now);
  await greet(trx, row, who.subjectId, now);
  await trx.insertInto("ticket_messages").values({ message_id: newId("tmg", now.getTime()), ticket_id: row.ticket_id, sender: "support", admin_id: who.subjectId, text, at: now }).execute();
  await trx.updateTable("support_tickets").set({ updated_at: now, last_message_at: now, ...(row.first_reply_at ? {} : { first_reply_at: now }) }).where("ticket_id", "=", row.ticket_id).execute();
}

/** v0.18.231 (contract.json#supportDesk.finish): the answer (if any), the `finished` messages, solved; one push for all. */
async function finishTicket(trx: Trx, who: Principal, row: TicketRow, text: string | undefined, now: Date): Promise<void> {
  if (row.status === "closed") throw new ApiError("invalid_transition", "This ticket is closed.", { reason: "ticket_closed" });
  if (row.status === "resolved") throw new ApiError("invalid_transition", "This ticket is already solved.", { reason: "ticket_not_open" });
  if (text !== undefined) await writeAnswer(trx, who, row, text, now);
  const autos = await sendAuto(trx, row, "finished", now, who.subjectId);
  await desk.finish(trx, who, { ...row, country: row.country ?? null, assigned_admin_id: row.assigned_admin_id ?? null, incident_id: row.incident_id ?? null }, text !== undefined, now);
  if (text !== undefined && row.origin === "movera") await moveraNotice(trx, row, text, undefined, now);
  else if (text !== undefined || autos > 0) await pushSupportAnswer(trx, row, now);
}

/**
 * POST /admin/tickets/{ticketId}/reply: the answer goes on the ticket; the status is pending unless said otherwise.
 * Solved or closed (plan job 19) ends the claim, so a colleague can reopen the ticket.
 */
export async function adminReply(trx: Trx, who: Principal, ticketId: string, body: { text: string; status?: "pending" | "resolved" | "closed" }, now: Date) {
  const row = await ticketForAdmin(trx, who, ticketId, true);
  await assertMine(trx, who, row);
  if (row.status === "closed") throw new ApiError("invalid_transition", "This ticket is closed.", { reason: "ticket_closed" });
  await handOver(trx, row, "staff", now);
  const status = body.status ?? "pending";
  await writeAnswer(trx, who, row, body.text, now);
  await trx.updateTable("support_tickets").set({ status, ...(status !== "pending" ? { solved_by: who.subjectId, solved_at: now } : {}), ...(status === "pending" ? {} : CLAIM_OVER) }).where("ticket_id", "=", ticketId).execute();
  await desk.refreshWaiting(trx, ticketId);
  await audit(trx, { adminId: who.subjectId, action: "ticket.reply", targetType: "ticket", targetId: ticketId, zoneId: row.zone_id, detail: { status }, at: now });
  // v0.18.53 §75 (owner Q39): the answer pushes the ticket's owner at once (never for a case the person cannot see).
  // v0.18.202 (moveraSend.reply): on a movera ticket the answer is a movera_message.
  if (row.origin === "movera") await moveraNotice(trx, row, body.text, undefined, now);
  else await pushSupportAnswer(trx, row, now);
  return afterCommand(trx, who, ticketId, now);
}

/** v0.18.202 step 3 fix 3 (moveraSend.close): close a Movera ticket without a message; no notice, no push. */
export async function closeMoveraTicket(trx: Trx, who: Principal, ticketId: string, now: Date) {
  const row = await ticketForAdmin(trx, who, ticketId, true);
  if (row.origin !== "movera") throw new ApiError("invalid_transition", "Only a Movera ticket closes without an answer.", { reason: "not_movera_ticket" });
  await assertMayOpen(trx, who, row);
  if (row.status !== "closed") {
    // Who ended it stays who ended it: closing a solved one changes only its state.
    await trx.updateTable("support_tickets").set({ status: "closed", ...(row.solved_at ? {} : { solved_by: who.subjectId, solved_at: now }), updated_at: now, ...CLAIM_OVER }).where("ticket_id", "=", ticketId).execute();
    await desk.refreshWaiting(trx, ticketId);
    await audit(trx, { adminId: who.subjectId, action: "ticket.close", targetType: "ticket", targetId: ticketId, zoneId: row.zone_id, detail: { before: row.status }, at: now });
  }
  return afterCommand(trx, who, ticketId, now);
}
