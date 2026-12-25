import { contract } from "../contract/contract.js";
import type { Executor } from "../db/db.js";
import { notify } from "../notifications/service.js";
import { ownLanguage, personCountry, pickNoticeLanguage, zoneCountry } from "../notifications/noticeLanguage.js";

/**
 * v0.18.53 §75 (owner Q39 2026-11-09, contract.json#support.answerPush): an admin's answer on a ticket (POST
 * /admin/tickets/{ticketId}/reply, and the trip tools' case opened visible to the person) pushes the ticket's owner at
 * once — kind support_reply, bell true, deep link per audience, data { ticketId, texts }, in the person's language
 * (else the ticket zone country's, else English). A service message: the push dispatcher never stops it for
 * Rider.consents.rideUpdates false. Never for the person's own message, nor for an admin-opened case the person
 * cannot see (visible_to_person false).
 */

type Lang = "sv" | "fr" | "en";
type Texts = Record<Lang, string>;
type Spec = { kind: string; deepLink: { rider: string; driver: string }; texts: { title: Texts; body: Texts } };

export const SUPPORT_ANSWER_PUSH: Spec = (contract as unknown as { support: { answerPush: Spec } }).support.answerPush;

const STAFF_TITLE: Texts = (contract as unknown as { driverNoticeGroups: { moveraSend: { defaultTitle: Texts } } }).driverNoticeGroups.moveraSend.defaultTitle;

type Ticket = { ticket_id: string; opened_by: "rider" | "driver" | "admin"; visible_to_person?: boolean | null; rider_id: string | null; driver_id: string | null; zone_id: string | null; country?: string | null };

type Person = { audience: "rider" | "driver"; subjectId: string };
function personOf(ticket: Pick<Ticket, "rider_id" | "driver_id">): Person | null {
  if (ticket.rider_id) return { audience: "rider", subjectId: ticket.rider_id };
  return ticket.driver_id ? { audience: "driver", subjectId: ticket.driver_id } : null;
}

/**
 * v0.18.66 §87: the one notice-language rule: the person's language, else the ticket's country (its zone's, else its
 * own), else the person's zone's country; TN fr; else en. Null when the person is not there. Also the language of the
 * automatic messages (v0.18.231, contract.json#supportDesk.autoMessages.language).
 */
export async function answerLanguage(ex: Executor, ticket: Pick<Ticket, "rider_id" | "driver_id" | "zone_id" | "country">): Promise<Lang | null> {
  const to = personOf(ticket);
  if (to === null) return null;
  const person =
    to.audience === "rider"
      ? await ex.selectFrom("riders").select("language").where("rider_id", "=", to.subjectId).executeTakeFirst()
      : await ex.selectFrom("drivers").select("language").where("driver_id", "=", to.subjectId).executeTakeFirst();
  if (!person) return null;
  return ownLanguage(person.language)
    ?? pickNoticeLanguage(null, (await zoneCountry(ex, ticket.zone_id)) ?? ticket.country ?? (await personCountry(ex, to.audience, to.subjectId)));
}

/** v0.18.231 (contract.json#chat.adminMessage.push): a staff member's own message to a rider: the notice shows its start. */
export async function pushStaffMessage(ex: Executor, ticket: Ticket, text: string, now: Date): Promise<void> {
  const language = await answerLanguage(ex, ticket);
  if (!ticket.rider_id || language === null) return;
  await notify(ex, {
    audience: "rider",
    subjectId: ticket.rider_id,
    kind: SUPPORT_ANSWER_PUSH.kind,
    title: STAFF_TITLE[language],
    body: text.length > 300 ? `${text.slice(0, 299)}…` : text,
    deepLink: SUPPORT_ANSWER_PUSH.deepLink.rider.replace("{ticketId}", ticket.ticket_id),
    bell: true,
    // L-STAFF-PUSH-LANGUAGE: the title in every language, as the Movera message does (moveraMessage.ts), so the bell
    // reads in the rider's language of the moment; the text a staff member wrote stays as written.
    data: { ticketId: ticket.ticket_id, texts: { title: STAFF_TITLE } },
  }, now);
}

/** Writes the notice inside the command's transaction (the dispatcher sends it after commit). Returns the notice id, or null when nobody is told. */
export async function pushSupportAnswer(ex: Executor, ticket: Ticket, now: Date): Promise<string | null> {
  if (ticket.opened_by === "admin" && ticket.visible_to_person !== true) return null;
  const to = personOf(ticket);
  const language = await answerLanguage(ex, ticket);
  if (to === null || language === null) return null;
  const { audience, subjectId } = to;
  return notify(ex, {
    audience,
    subjectId,
    kind: SUPPORT_ANSWER_PUSH.kind,
    title: SUPPORT_ANSWER_PUSH.texts.title[language],
    body: SUPPORT_ANSWER_PUSH.texts.body[language],
    deepLink: SUPPORT_ANSWER_PUSH.deepLink[audience].replace("{ticketId}", ticket.ticket_id),
    bell: true,
    // Every language, so the Notifications list shows the reader's language of the moment (notificationView).
    data: { ticketId: ticket.ticket_id, texts: SUPPORT_ANSWER_PUSH.texts },
  }, now);
}

/** Contract 0.18.299: the words of a reopened ticket's notice (PROPOSED sv, fr). */
export const REOPENED_BODY: Texts = {
  en: "Support opened your conversation again.",
  sv: "Supporten har öppnat ditt ärende igen.",
  fr: "L'assistance a rouvert votre conversation.",
};

/**
 * Contract 0.18.299: staff reopened the ticket: its owner is told once, the way an answer is (the same kind, link and
 * data.ticketId, so the apps read the ticket again): support_reply, or movera_message on a ticket Movera opened. The words
 * do not say there is an answer; the staff member's reason is never sent. Never for a case the person cannot see.
 */
export async function pushReopened(ex: Executor, ticket: Ticket & { origin?: string }, now: Date): Promise<string | null> {
  if (ticket.opened_by === "admin" && ticket.visible_to_person !== true) return null;
  const to = personOf(ticket);
  const language = await answerLanguage(ex, ticket);
  if (to === null || language === null) return null;
  return notify(ex, {
    audience: to.audience,
    subjectId: to.subjectId,
    kind: ticket.origin === "movera" && to.audience === "driver" ? "movera_message" : SUPPORT_ANSWER_PUSH.kind,
    title: STAFF_TITLE[language],
    body: REOPENED_BODY[language],
    deepLink: SUPPORT_ANSWER_PUSH.deepLink[to.audience].replace("{ticketId}", ticket.ticket_id),
    bell: true,
    data: { ticketId: ticket.ticket_id, texts: { title: STAFF_TITLE, body: REOPENED_BODY } },
  }, now);
}
