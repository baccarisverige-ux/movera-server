import type { Executor, Trx } from "../db/db.js";
import { scheduleTimer, type TimerHandler } from "../jobs/timers.js";
import { watchAi } from "./ai/flow.js";
import { freeUnanswered } from "./autoFree.js";
import { sendSilenceMessages } from "./autoMessages.js";
import { freeStaffOff } from "./claims.js";

/**
 * v0.18.231 (contract.json#supportDesk.autoFree, autoMessages): the support chat's own 30-second job: chats of staff who
 * are off are free, a chat the AI left without an answer gets a person (0.18.323), chats without an answer are free, and the silence messages go out.
 * SAFETY: its own timer and its own transaction, on the housekeeping lane. It never runs in the alert sweep, so a slow or
 * failing one cannot delay or stop an SOS alert. A failure is tried again like every timer's, and raises an alert.
 */
export const SUPPORT_CHORES = "support_chores";
export const SUPPORT_CHORES_MS = 30_000;

export async function runSupportChores(trx: Trx, now: Date): Promise<void> {
  await watchAi(trx, now);
  await freeStaffOff(trx, now);
  await freeUnanswered(trx, now);
  await sendSilenceMessages(trx, now);
}

export const supportChoresHandler: TimerHandler = async (trx, timer) => {
  await runSupportChores(trx, timer.firedAt);
  await scheduleTimer(trx, { kind: SUPPORT_CHORES, refId: "all", dueAt: new Date(timer.firedAt.getTime() + SUPPORT_CHORES_MS) });
};

export async function ensureSupportChores(ex: Executor, now: Date = new Date()): Promise<void> {
  await ex.insertInto("timers").values({ kind: SUPPORT_CHORES, ref_id: "all", due_at: now }).onConflict((oc) => oc.columns(["kind", "ref_id"]).doNothing()).execute();
}
