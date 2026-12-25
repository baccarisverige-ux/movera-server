import type { Trx } from "../db/db.js";
import { newId } from "../ids.js";
import { answerLanguage } from "./answerPush.js";
import type { AutoTicket } from "./autoMessages.js";
import { DELETION_CATEGORY } from "./autoList.js";

/**
 * Contract 0.18.305 (contract.json#supportDesk.joinedLine; owner 2026-12-25): each time another staff member comes into a
 * conversation, one line in it says so. Not a setting and not an answer: ticket_messages.auto keeps it out of every
 * "has staff answered", and it is never unread, never the last words and moves no time of the ticket.
 */
export const JOINED = "support_joined";
const TEXT = { en: "{name} has joined the conversation", sv: "{name} har gått med i konversationen", fr: "{name} a rejoint la conversation" };
const NO_NAME = "Movera Support";

/**
 * The staff member who is in the conversation: who joined last; before the first line who wrote last on it (he began it, or
 * answered before 0.18.305), else who took it last.
 */
async function lastIn(trx: Trx, ticket: AutoTicket): Promise<string | null> {
  const newest = (joined: boolean) => {
    const q = trx.selectFrom("ticket_messages").select("admin_id").where("ticket_id", "=", ticket.ticket_id).where("admin_id", "is not", null);
    return (joined ? q.where("auto", "=", JOINED) : q).orderBy("n", "desc").limit(1).executeTakeFirst();
  };
  return ((await newest(true)) ?? (await newest(false)))?.admin_id ?? ticket.worked_by?.at(-1) ?? null;
}

/** The caller has locked the ticket's row and `ticket` is the row as it was before; called before greet() and the answer. */
export async function join(trx: Trx, ticket: AutoTicket, adminId: string, now: Date): Promise<void> {
  if (ticket.category === DELETION_CATEGORY || (ticket.opened_by === "admin" && ticket.visible_to_person !== true)) return;
  if ((await lastIn(trx, ticket)) === adminId) return;
  const lang = await answerLanguage(trx, ticket);
  if (lang === null) return;
  const admin = await trx.selectFrom("admins").select("first_name").where("admin_id", "=", adminId).executeTakeFirst();
  const text = TEXT[lang].replace("{name}", () => admin?.first_name?.trim() || NO_NAME);
  await trx.insertInto("ticket_messages").values({ message_id: newId("tmg", now.getTime()), ticket_id: ticket.ticket_id, sender: "support", admin_id: adminId, text, auto: JOINED, at: now }).execute();
}
