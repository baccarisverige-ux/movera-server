import type { Db, Trx } from "../../db/db.js";
import { newId } from "../../ids.js";
import type { Timer, TimerHandler } from "../../jobs/timers.js";
import { pushSupportAnswer } from "../answerPush.js";
import { AiFailure, type AiReply, type AiRequest, costOf, type FailureKind, type Usage } from "./client.js";
import { rideFacts } from "./facts.js";
import { AI_MESSAGE, aiFor, answersIn, callStaff, dangerNotAnswered, handOver, mayEndByHim, numberFor, SUPPORT_AI, talkLanguage, type AiTicket, type Handed } from "./flow.js";
import { supportAi } from "./parts.js";
import { cleanWords, withoutRideLines } from "./sent.js";
import { aiSettings } from "./settings.js";
import { wrongWithText } from "./textChecks.js";
import { aiWordsOf, type Lang, WORDS } from "./words.js";
import * as desk from "../desk.js";

export { SUPPORT_AI };

/**
 * Contract 0.18.323 (contract.json#supportDesk.aiFirst.job): makes one booked call and writes what came of it. All of it is
 * in `prepare`, which the timer runner calls with no transaction and no lock: nothing in the database waits for the AI.
 * Two server copies can both start the same job (timers.ts frees the row first); the call belongs to the one that marks it
 * as begun, and that one writes the result itself. If it dies on the way, the second watch (flow.ts watchAi) hands over.
 */
const handler: TimerHandler = async () => undefined;
handler.prepare = async (db, timer) => {
  await answerOne(db, timer);
  return true;
};
export const supportAiHandler: TimerHandler = handler;

type Call = { call_id: string; ticket_id: string; message_n: string; model: string; booked_at: Date };
type Came = { reply: AiReply; request: AiRequest } | { failed: FailureKind; usage: Usage | undefined };

async function answerOne(db: Db, timer: Timer): Promise<void> {
  const call = await db.updateTable("support_ai_calls").set({ started_at: timer.firedAt }).where("call_id", "=", timer.refId).where("started_at", "is", null).where("ended_at", "is", null)
    .returning(["call_id", "ticket_id", "message_n", "model", "booked_at"]).executeTakeFirst();
  if (!call) return;
  const began = Date.now();
  const came = await ask(db, call, timer.firedAt);
  const now = new Date(timer.firedAt.getTime() + Date.now() - began);
  await db.transaction().execute((trx) => settle(trx, call, came, now));
}

/** The question and its answer. Any fault on the way is a failed call: a person takes over. */
async function ask(db: Db, call: Call, now: Date): Promise<Came> {
  const nothing = { input: 0, output: 0 };
  let begun = false;
  try {
    const { client } = supportAi();
    const { limits } = await aiSettings(db);
    if (!client || !limits) return { failed: "key", usage: nothing };
    // The seconds count from his message: a job that waited in line has less left.
    const timeoutMs = limits.answerSeconds * 1000 - (now.getTime() - call.booked_at.getTime());
    if (timeoutMs <= 0) return { failed: "slow", usage: nothing };
    const request = await requestOf(db, call.ticket_id, now);
    begun = true;
    return { request, reply: await inTime(client.answer(request, { model: call.model, timeoutMs }), timeoutMs) };
  } catch (error) {
    const failed = error instanceof AiFailure ? error.kind : "error";
    // The kind only: never a text, never the key.
    console.warn(JSON.stringify({ msg: "support AI: no answer, a person takes over", kind: failed }));
    return { failed, usage: begun ? (error instanceof AiFailure ? error.usage : undefined) : nothing };
  }
}
async function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new AiFailure("slow")), ms)));
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

const NO_WORDS = "(no words, only the ride was chosen)";
/** contract.json#supportDesk.aiFirst.sent: the whole of what leaves the server. */
export async function requestOf(db: Db, ticketId: string, now: Date): Promise<AiRequest> {
  const t = await db.selectFrom("support_tickets").selectAll().where("ticket_id", "=", ticketId).executeTakeFirstOrThrow();
  const person = t.rider_id ? "rider" : "driver";
  const { facts, hide } = await rideFacts(db, { actor: person, subjectId: (t.rider_id ?? t.driver_id)! }, t.trip_id, now);
  const rows = await db.selectFrom("ticket_messages").select(["sender", "text", "auto"]).where("ticket_id", "=", ticketId).orderBy("n").execute();
  const lines = rows.flatMap((m): AiRequest["lines"] => {
    if (m.sender !== "support") return [{ from: "person", text: cleanWords(withoutRideLines(m.text), hide) || NO_WORDS }];
    return m.auto === AI_MESSAGE ? [{ from: "ai", text: aiWordsOf(m.text) }] : [];
  });
  return { person, language: await talkLanguage(db, t), topic: t.category, facts: [...supportAi().general, ...facts], lines };
}

/** What the reply does to the chat: a reason for a person, or a text to show. */
function judge(came: Came): { reason: Handed } | { text: string; full: boolean; language: Lang } {
  if ("failed" in came) return { reason: came.failed === "slow" ? "slow" : "error" };
  const { reply, request } = came;
  if (reply.kind === "wants_person") return { reason: "asked_person" };
  if (reply.kind === "does_not_know") return { reason: "does_not_know" };
  const full = reply.kind === "answer";
  const sent = new Set(request.facts.map((f) => f.id));
  if (full && (reply.facts.length === 0 || reply.facts.some((id) => !sent.has(id)))) return { reason: "no_fact" };
  const known = [...request.facts.map((f) => f.value), ...request.lines.filter((l) => l.from === "person").map((l) => l.text)].join("\n");
  const wrong = wrongWithText(reply.text, known);
  if (wrong !== null) {
    console.warn(JSON.stringify({ msg: "support AI: a text was not shown, a person takes over", check: wrong }));
    return { reason: "text_refused" };
  }
  return { text: reply.text, full, language: request.language };
}

/** Under the ticket's lock: only when the AI still has it and he has not written since. */
async function settle(trx: Trx, call: Call, came: Came, now: Date): Promise<void> {
  const t = (await trx.selectFrom("support_tickets").selectAll().where("ticket_id", "=", call.ticket_id).forUpdate().executeTakeFirst()) as AiTicket | undefined;
  const newest = await trx.selectFrom("ticket_messages").select("n").where("ticket_id", "=", call.ticket_id).where("sender", "!=", "support").orderBy("n", "desc").limit(1).executeTakeFirst();
  const current = t?.ai_state === "thinking" && newest?.n === call.message_n;
  const usage = "failed" in came ? came.usage : came.reply.usage;
  const result = !current ? "dropped" : "failed" in came ? came.failed : came.reply.kind;
  await trx.updateTable("support_ai_calls").set({
    ended_at: now, result, ...(usage ? { cost_microusd: costOf(call.model, usage), input_tokens: usage.input, output_tokens: usage.output } : {}),
  }).where("call_id", "=", call.call_id).execute();
  if (!current || !t) return;
  const s = await aiFor(trx, t.rider_id ? { actor: "rider", subjectId: t.rider_id } : { actor: "driver", subjectId: t.driver_id! }, await desk.ticketCountry(trx, t));
  const sawDanger = "reply" in came && came.reply.danger;
  if (s === null) return handOver(trx, t, "switched_off", now, sawDanger);
  const danger = sawDanger || (await dangerNotAnswered(trx, t.ticket_id));
  if (danger) await callStaff(trx, t, now);
  const next = judge(came);
  if ("reason" in next) return handOver(trx, t, next.reason, now, danger);
  // The last allowed answer asks something: nobody could answer him afterwards, so a person takes over now.
  if (!next.full && (await answersIn(trx, t.ticket_id)) >= s.limits.answersPerTicket) return handOver(trx, t, "limit", now, danger);
  // Once danger was seen the server asks under every answer if he wants a person, never if it is solved.
  const state = !mayEndByHim(t) ? "offered" : next.full ? "asked" : "talking";
  const question = state === "offered" ? [WORDS.wantPerson[next.language]] : state === "asked" ? [WORDS.question[next.language]] : [];
  const text = [...(danger ? [await numberFor(trx, t)] : []), next.text, ...question].join("\n\n");
  await trx.insertInto("ticket_messages").values({ message_id: newId("tmg", now.getTime()), ticket_id: t.ticket_id, sender: "support", admin_id: null, text, auto: AI_MESSAGE, at: now }).execute();
  await trx.updateTable("support_tickets").set({ ai_state: state, ai_since: now, updated_at: now, last_message_at: now }).where("ticket_id", "=", t.ticket_id).execute();
  await pushSupportAnswer(trx, { ...t, country: t.country ?? null }, now);
}
