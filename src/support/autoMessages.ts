import { sql } from "kysely";
import { contract } from "../contract/contract.js";
import type { Trx } from "../db/db.js";
import { newId } from "../ids.js";
import { answerLanguage, pushSupportAnswer } from "./answerPush.js";
import { NAME, NAMED, SILENCES, type AutoMessage, type AutoWhen } from "./autoList.js";
import * as desk from "./desk.js";

/**
 * Contract v0.18.231 (contract.json#supportDesk.autoMessages; owner 2026-12-22): the automatic messages of the support
 * chat, a list per country in the support settings, all off until an admin switches one on. An automatic message is
 * never an answer: every reader of "has staff answered" skips the rows with ticket_messages.auto.
 */
const DELETION_CATEGORY = (contract as unknown as { deletionFollowUp: { category: string } }).deletionFollowUp.category;
/** How many tickets one sweep sends one silence message to; the rest follow 30 seconds later. */
const SILENCE_BATCH = 200;

export type AutoTicket = {
  ticket_id: string;
  opened_by: "rider" | "driver" | "admin";
  visible_to_person?: boolean | null;
  rider_id: string | null;
  driver_id: string | null;
  zone_id: string | null;
  country?: string | null;
  category: string;
  worked_by?: string[];
};

/** autoMessages.never, but for the ticket's status (the callers know it); an internal case has nobody to write to. */
function mayWrite(ticket: AutoTicket, when: AutoWhen): boolean {
  if (ticket.category === DELETION_CATEGORY) return false;
  if (ticket.opened_by !== "admin") return true;
  return (NAMED.includes(when) || when === "reopened") && ticket.visible_to_person === true;
}

/** Writes these messages on the ticket, in list order; returns how many. `staffId`: who took or finished the chat. */
async function write(trx: Trx, ticket: AutoTicket, messages: readonly AutoMessage[], now: Date, staffId?: string): Promise<number> {
  if (messages.length === 0) return 0;
  const name = staffId === undefined ? null : ((await trx.selectFrom("admins").select("first_name").where("admin_id", "=", staffId).executeTakeFirst())?.first_name ?? null);
  const lang = await answerLanguage(trx, ticket);
  if (lang === null) return 0;
  let sent = 0;
  for (const m of messages) {
    const text = m.text[lang];
    if (text.includes(NAME) && !name) continue;
    // Only support_took carries the staff member (his first name is shown beside it); the others are "Movera Support".
    await trx.insertInto("ticket_messages").values({ message_id: newId("tmg", now.getTime()), ticket_id: ticket.ticket_id, sender: "support", admin_id: m.when === "support_took" ? (staffId ?? null) : null, text: text.replaceAll(NAME, () => name ?? ""), auto: m.when, at: now }).execute();
    sent++;
  }
  if (sent > 0) await trx.updateTable("support_tickets").set({ updated_at: now, last_message_at: now }).where("ticket_id", "=", ticket.ticket_id).execute();
  return sent;
}

/** The messages of this moment that are on in the ticket's country, written now (person_wrote, finished, reopened). */
export async function sendAuto(trx: Trx, ticket: AutoTicket, when: AutoWhen, now: Date, staffId?: string): Promise<number> {
  if (!mayWrite(ticket, when)) return 0;
  const { autoMessages } = await desk.settingsOf(trx, await desk.ticketCountry(trx, ticket));
  return write(trx, ticket, autoMessages.filter((m) => m.on && m.when === when), now, staffId);
}

/**
 * support_took: a staff member took the ticket (claim) or answers it. His first time on this ticket is remembered
 * (worked_by) and greets the person; every later time does nothing. Returns how many messages were written.
 */
export async function greet(trx: Trx, ticket: AutoTicket, adminId: string, now: Date): Promise<number> {
  if (ticket.worked_by?.includes(adminId)) return 0;
  await trx.updateTable("support_tickets").set({ worked_by: sql<string[]>`array_append(worked_by, ${adminId})` }).where("ticket_id", "=", ticket.ticket_id).execute();
  return sendAuto(trx, ticket, "support_took", now, adminId);
}

/* ---------------------------------------------------------------- silence: run by the support chores */

type Due = AutoTicket & { key: string };

/**
 * The tickets one silence message is due for. The key names the silence: for support_silent the last staff answer
 * before it, for person_silent the person's last message; ticket_auto_sent keeps the keys that were sent. A ticket a
 * request works on now is skipped (the next sweep sees it), so a sweep never waits for a request.
 */
async function due(trx: Trx, country: string, m: AutoMessage, onSince: Date, now: Date): Promise<Due[]> {
  const since = new Date(now.getTime() - m.minutes! * 60_000);
  const support = m.when === "support_silent";
  const { rows } = await sql<Due>`
    SELECT s.ticket_id, s.opened_by, s.visible_to_person, s.rider_id, s.driver_id, s.zone_id, s.country, s.category, k.key
      FROM support_tickets s
      LEFT JOIN zones z ON z.zone_id = s.zone_id
      CROSS JOIN LATERAL (
        SELECT ${`${m.when}:${m.id}:`} || coalesce(max(x.n), 0) AS key FROM ticket_messages x
         WHERE x.ticket_id = s.ticket_id AND x.auto IS NULL AND ${support ? sql`x.sender = 'support'` : sql`x.sender <> 'support'`}
      ) k
     WHERE coalesce(z.country, s.country, ${desk.SUPPORT_FALLBACK_COUNTRY}) = ${country}
       AND s.opened_by <> 'admin' AND s.category <> ${DELETION_CATEGORY}
       AND ${support
         ? sql`s.status = 'open' AND s.waiting_since <= ${since} AND s.waiting_since >= ${onSince}`
         : sql`s.status = 'pending' AND (SELECT l.sender = 'support' AND l.at <= ${since} AND l.at >= ${onSince} FROM ticket_messages l WHERE l.ticket_id = s.ticket_id AND l.auto IS NULL ORDER BY l.n DESC LIMIT 1)`}
       AND NOT EXISTS (SELECT 1 FROM ticket_auto_sent a WHERE a.ticket_id = s.ticket_id AND a.key = k.key)
     ORDER BY s.last_message_at, s.ticket_id
     LIMIT ${SILENCE_BATCH}
       FOR UPDATE OF s SKIP LOCKED`.execute(trx);
  return rows;
}

/** Sends the silence messages that are due, in every country that has one on. */
export async function sendSilenceMessages(trx: Trx, now: Date): Promise<number> {
  let sent = 0;
  for (const { country, autoMessages, autoSince } of await desk.savedSettings(trx)) {
    for (const m of autoMessages) {
      if (!m.on || !SILENCES.includes(m.when)) continue;
      const onSince = autoSince[m.id];
      if (onSince === undefined) continue;
      for (const ticket of await due(trx, country, m, new Date(onSince), now)) {
        const first = await trx.insertInto("ticket_auto_sent").values({ ticket_id: ticket.ticket_id, key: ticket.key, sent_at: now }).onConflict((oc) => oc.columns(["ticket_id", "key"]).doNothing()).returning("ticket_id").executeTakeFirst();
        if (first === undefined) continue;
        const n = await write(trx, ticket, [m], now);
        sent += n;
        if (n > 0 && m.when === "person_silent") await pushSupportAnswer(trx, ticket, now);
      }
    }
  }
  return sent;
}

/** v0.18.231 (personUnread), for a query on support_tickets: did support write after the person last opened the ticket? */
export const unreadForPerson = sql<boolean>`EXISTS (
  SELECT 1 FROM ticket_messages u
   WHERE u.ticket_id = support_tickets.ticket_id AND u.sender = 'support' AND u.auto IS DISTINCT FROM 'person_wrote'
     AND u.n > support_tickets.person_read_n)`;
