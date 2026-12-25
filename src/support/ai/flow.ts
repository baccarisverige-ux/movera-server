import { sql } from "kysely";
import type { Executor, Trx } from "../../db/db.js";
import type { AiState } from "../../db/schema/support.js";
import { ApiError } from "../../http/errors.js";
import { newId } from "../../ids.js";
import { audit } from "../../admin/audit.js";
import { isAdminRole, permissionsOf } from "../../admin/permissions.js";
import { pokeAlerts } from "../../alerts/detector.js";
import { moderationOf } from "../../auth/limitedSession.js";
import { scheduleTimer } from "../../jobs/timers.js";
import { riderBlocked } from "../../riders/moderation.js";
import { answerLanguage } from "../answerPush.js";
import { givenTo } from "../claims.js";
import * as desk from "../desk.js";
import { SAFETY_TOPICS } from "../inbox.js";
import { mostItCosts } from "./client.js";
import { hasArabicLetters } from "./danger.js";
import { supportAi } from "./parts.js";
import { aiSettings, isReady, type ReadySettings } from "./settings.js";
import { isLang, type Lang, WORDS, yesOrNo } from "./words.js";

/**
 * Contract 0.18.323 (contract.json#supportDesk.aiFirst): who has a conversation, the AI or a person, and every move
 * between them. The state is support_tickets.ai_state; NULL = a person from the start. A ticket a person got stays his:
 * nothing here ever gives it back to the AI. Every function gets the ticket's row locked by its caller.
 */
export const SUPPORT_AI = "support_ai";
export const AI_MESSAGE = "ai";
export const AI_HANDED = "ai_handed";
const AI_HAS: readonly AiState[] = ["thinking", "talking", "asked"];
export const aiHas = (state: AiState | null | undefined): boolean => state != null && AI_HAS.includes(state);

type Who = { actor: "rider" | "driver"; subjectId: string };
export type AiTicket = {
  ticket_id: string; category: string; zone_id: string | null; country?: string | null; rider_id: string | null; driver_id: string | null;
  opened_by: "rider" | "driver" | "admin"; ai_state?: AiState | null; assigned_admin_id?: string | null;
};
const personOf = (t: Pick<AiTicket, "rider_id" | "driver_id">): Who => (t.rider_id ? { actor: "rider", subjectId: t.rider_id } : { actor: "driver", subjectId: t.driver_id! });

/* ---------------------------------------------------------------- may the AI answer him, and this text */

/** WAITS FOR THE OWNER (plan question 8): a paused or banned rider. Until then a person answers him. */
async function aiAnswersThisPerson(ex: Executor, who: Who, now: Date): Promise<boolean> {
  return who.actor !== "rider" || !riderBlocked(await moderationOf(ex, who.subjectId), now);
}

/** The settings when the AI may answer this person: his country is on, or he is on the test list. */
export async function aiFor(ex: Executor, who: Who, country: string, now: Date): Promise<ReadySettings | null> {
  const s = await aiSettings(ex);
  if (!isReady(s)) return null;
  const on = s.countries[country] === true || (await ex.selectFrom("support_ai_testers").select("person_id").where("person", "=", who.actor).where("person_id", "=", who.subjectId).executeTakeFirst()) !== undefined;
  return on && (await aiAnswersThisPerson(ex, who, now)) ? s : null;
}

/** Why a person must answer this text, decided without the AI, or null. */
function forPerson(text: string, s: ReadySettings): Handed | null {
  if (supportAi().dangerous(text)) return "danger";
  if (hasArabicLetters(text)) return "language";
  return text.length > s.limits.maxMessageChars ? "too_long" : null;
}

/* ---------------------------------------------------------------- the limits, taken before the call */

const DAY_MS = 86_400_000;
const FAILED = ["error", "slow"];
/**
 * Is there a place for one more call? The lock is held until the booking commits, so many messages at once cannot pass a
 * limit together. A call that cost nothing (thrown away before it began) takes no place.
 */
async function hasPlace(trx: Trx, who: Who, s: ReadySettings, now: Date, ticketId?: string): Promise<boolean> {
  await sql`SELECT pg_advisory_xact_lock(hashtext('support_ai_places'))`.execute(trx);
  const { limits } = s;
  if (ticketId !== undefined && (await answersIn(trx, ticketId)) >= limits.answersPerTicket) return false;
  const his = await trx.selectFrom("support_ai_calls").select(sql<string>`count(*)`.as("n")).where("person_id", "=", who.subjectId).where("person", "=", who.actor).where("booked_at", ">", new Date(now.getTime() - DAY_MS)).where("cost_microusd", ">", "0").executeTakeFirstOrThrow();
  if (Number(his.n) >= limits.answersPerPersonDay) return false;
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const spent = await trx.selectFrom("support_ai_calls").select([sql<string>`coalesce(sum(cost_microusd), 0)`.as("month"), sql<string>`coalesce(sum(cost_microusd) FILTER (WHERE booked_at >= ${day}), 0)`.as("day")]).where("booked_at", ">=", month).executeTakeFirstOrThrow();
  const next = mostItCosts(s.model);
  if (Number(spent.day) + next > limits.usdPerDay * 1e6 || Number(spent.month) + next > limits.usdPerMonth * 1e6) return false;
  const last = await trx.selectFrom("support_ai_calls").select(["result", "ended_at"]).where("ended_at", "is not", null).where("result", "!=", "dropped").orderBy("ended_at", "desc").limit(limits.pauseAfterErrors).execute();
  const paused = last.length === limits.pauseAfterErrors && last.every((c) => FAILED.includes(c.result ?? "")) && last[0]!.ended_at!.getTime() > now.getTime() - limits.pauseMinutes * 60_000;
  return !paused;
}
/** How many answers of the AI this conversation has used. */
export async function answersIn(ex: Executor, ticketId: string): Promise<number> {
  return Number((await ex.selectFrom("support_ai_calls").select(sql<string>`count(*)`.as("n")).where("ticket_id", "=", ticketId).where("cost_microusd", ">", "0").executeTakeFirstOrThrow()).n);
}

/** The AI's turn on his message `n`: one call per message is booked, and the job that makes it. */
async function book(trx: Trx, t: AiTicket, n: string, s: ReadySettings, now: Date): Promise<void> {
  await dropWaiting(trx, t.ticket_id, now);
  const who = personOf(t);
  const callId = newId("aic", now.getTime());
  await trx.insertInto("support_ai_calls").values({ call_id: callId, ticket_id: t.ticket_id, message_n: n, person: who.actor, person_id: who.subjectId, country: t.country ?? null, model: s.model, cost_microusd: mostItCosts(s.model), booked_at: now }).execute();
  await trx.updateTable("support_tickets").set({ ai_state: "thinking", ai_since: now }).where("ticket_id", "=", t.ticket_id).execute();
  await scheduleTimer(trx, { kind: SUPPORT_AI, refId: callId, dueAt: now }, { wake: true });
}
/** Calls of the ticket that nobody has begun: they are not made, and cost nothing. */
async function dropWaiting(trx: Trx, ticketId: string, now: Date): Promise<void> {
  await trx.updateTable("support_ai_calls").set({ ended_at: now, result: "dropped", cost_microusd: 0 }).where("ticket_id", "=", ticketId).where("started_at", "is", null).where("ended_at", "is", null).execute();
}

/* ---------------------------------------------------------------- the moves */

/**
 * A new ticket: does the AI answer it? null = a person, exactly as before. Called before the ticket is written, because
 * the topic's staff member gets it only when a person answers. The returned function books the call for its first message.
 */
export async function aiStarts(trx: Trx, who: Who, t: { category: string; subject: string; text: string; country: string | null }, now: Date): Promise<((ticket: AiTicket, n: string) => Promise<void>) | null> {
  if (SAFETY_TOPICS.includes(t.category)) return null;
  const s = await aiFor(trx, who, t.country ?? desk.SUPPORT_FALLBACK_COUNTRY, now);
  if (s === null || supportAi().dangerous(t.subject) || forPerson(t.text, s) !== null || !(await hasPlace(trx, who, s, now))) return null;
  return (ticket, n) => book(trx, ticket, n, s, now);
}

/** He wrote (message `n`) in a chat the AI has. Afterwards the AI thinks, a person has it, or it is solved. */
export async function heWrote(trx: Trx, t: AiTicket, n: string, text: string, now: Date): Promise<void> {
  const who = personOf(t);
  const s = await aiFor(trx, who, await desk.ticketCountry(trx, t), now);
  if (s === null) return handOver(trx, t, "switched_off", now);
  const why = forPerson(text, s);
  if (why !== null) return handOver(trx, t, why, now);
  const said = t.ai_state === "asked" ? yesOrNo(text) : null;
  if (said !== null) return said ? heSaidYes(trx, t, now) : handOver(trx, t, "not_solved", now);
  if (!(await hasPlace(trx, who, s, now, t.ticket_id))) return handOver(trx, t, "limit", now);
  await book(trx, t, n, s, now);
}

/** The buttons Yes and No: his choice stands in the chat as his own message. */
export async function heChose(trx: Trx, t: AiTicket, yes: boolean, now: Date): Promise<void> {
  if (t.ai_state !== "asked") throw new ApiError("invalid_transition", "This conversation has no open question.", { reason: "ticket_not_asked" });
  const text = WORDS[yes ? "yes" : "no"][await talkLanguage(trx, t)];
  await trx.insertInto("ticket_messages").values({ message_id: newId("tmg", now.getTime()), ticket_id: t.ticket_id, sender: personOf(t).actor, admin_id: null, text, at: now }).execute();
  await trx.updateTable("support_tickets").set({ updated_at: now, last_message_at: now }).where("ticket_id", "=", t.ticket_id).execute();
  if (yes) await heSaidYes(trx, t, now);
  else await handOver(trx, t, "not_solved", now);
}

/** WAITS FOR THE OWNER (plan question 6): what Yes does; both of its answers say solved, with the stars. A chat he leaves without a word stays with the AI until he answers it too. */
async function heSaidYes(trx: Trx, t: AiTicket, now: Date): Promise<void> {
  await trx.updateTable("support_tickets").set({ ai_state: "solved", ai_since: now, status: "resolved", solved_at: now, updated_at: now }).where("ticket_id", "=", t.ticket_id).execute();
  await desk.refreshWaiting(trx, t.ticket_id);
}

export type Handed =
  | "not_solved" | "asked_person" | "danger" | "does_not_know" | "no_fact" | "language" | "text_refused" | "too_long"
  | "limit" | "error" | "slow" | "switched_off" | "staff";
const HE_WANTED: readonly Handed[] = ["not_solved", "asked_person"];

/**
 * The only way from the AI to a person: once per conversation, with one line. From this moment it is an ordinary open
 * ticket: the waiting time, the limits and the staff alert begin now, and the topic's staff member gets it (not when a
 * staff member took it himself). A chat he called solved gets here only when staff open it again.
 */
export async function handOver(trx: Trx, t: AiTicket, reason: Handed, now: Date): Promise<void> {
  if (!aiHas(t.ai_state) && t.ai_state !== "solved") return;
  await dropWaiting(trx, t.ticket_id, now);
  const line = WORDS[HE_WANTED.includes(reason) ? "understood" : "handOver"][await talkLanguage(trx, t)];
  await trx.insertInto("ticket_messages").values({ message_id: newId("tmg", now.getTime()), ticket_id: t.ticket_id, sender: "support", admin_id: null, text: line, auto: AI_HANDED, at: now }).execute();
  await trx.updateTable("support_tickets").set({ ai_state: "handed", ai_since: now, handed_at: now, handed_reason: reason, updated_at: now, last_message_at: now }).where("ticket_id", "=", t.ticket_id).execute();
  t.ai_state = "handed";
  if (reason !== "staff" && !t.assigned_admin_id) {
    const to = await desk.autoAssignee(trx, t.zone_id, t.category, t.country ?? null, (role) => (isAdminRole(role) ? permissionsOf(role) : []));
    if (to) {
      await trx.updateTable("support_tickets").set(givenTo(to, now)).where("ticket_id", "=", t.ticket_id).execute();
      await audit(trx, { adminId: null, action: "ticket.assign", targetType: "ticket", targetId: t.ticket_id, zoneId: t.zone_id, detail: { before: null, after: to, reason: "topic" }, at: now });
    }
  }
  await desk.refreshWaiting(trx, t.ticket_id);
  await pokeAlerts(trx, now);
}

/** WAITS FOR THE OWNER (plan question 7): the language of the server's own lines: the one he writes in, else his app's. */
export async function talkLanguage(ex: Executor, t: AiTicket): Promise<Lang> {
  const last = await ex.selectFrom("support_ai_calls").select("language").where("ticket_id", "=", t.ticket_id).where("language", "is not", null).orderBy("message_n", "desc").limit(1).executeTakeFirst();
  return isLang(last?.language) ? last.language : ((await answerLanguage(ex, { ...t, country: t.country ?? null })) ?? "en");
}

/* ---------------------------------------------------------------- the second watch */

/** Longer than the set seconds, so the job that is only slow ends first. */
const WATCH_EXTRA_MS = 5000;
const WATCH_BATCH = 200;

/**
 * Every 30 seconds, on another lane than the AI's own job (support/chores.ts): a chat whose answer never came, and the
 * chats of everybody the AI may no longer answer, get a person. A ticket a request works on now is seen the next time.
 */
export async function watchAi(trx: Trx, now: Date): Promise<number> {
  const s = await aiSettings(trx);
  const ready = isReady(s);
  const late = ready ? new Date(now.getTime() - s.limits.answerSeconds * 1000 - WATCH_EXTRA_MS) : now;
  const on = ready ? Object.keys(s.countries).filter((c) => s.countries[c]) : [];
  const off = sql<boolean>`(${!ready}::boolean OR (NOT coalesce(z.country, t.country, ${desk.SUPPORT_FALLBACK_COUNTRY}) = ANY(${on}::text[])
      AND NOT EXISTS (SELECT 1 FROM support_ai_testers p WHERE p.person_id = coalesce(t.rider_id, t.driver_id) AND p.person = CASE WHEN t.rider_id IS NULL THEN 'driver' ELSE 'rider' END)))`;
  const { rows } = await sql<AiTicket & { off: boolean }>`
    SELECT t.ticket_id, t.category, t.zone_id, t.country, t.rider_id, t.driver_id, t.opened_by, t.ai_state, t.assigned_admin_id, ${off} AS off
      FROM support_tickets t LEFT JOIN zones z ON z.zone_id = t.zone_id
     WHERE t.ai_state IN ('thinking', 'talking', 'asked') AND (${off} OR (t.ai_state = 'thinking' AND t.ai_since <= ${late}))
     ORDER BY t.ai_since LIMIT ${WATCH_BATCH}
       FOR UPDATE OF t SKIP LOCKED`.execute(trx);
  for (const t of rows) await handOver(trx, t, t.off ? "switched_off" : "slow", now);
  return rows.length;
}
