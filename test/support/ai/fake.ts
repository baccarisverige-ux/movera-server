import { AiFailure, type AiClient, type AiReply, type AiRequest, type FailureKind } from "../../../src/support/ai/client.js";
import { supportAiHandler, SUPPORT_AI } from "../../../src/support/ai/job.js";
import { setSupportAi } from "../../../src/support/ai/parts.js";
import { runSupportChores } from "../../../src/support/chores.js";
import { TimerWorker } from "../../../src/jobs/timers.js";
import type { Admin, Json, Sim } from "../../e2e/harness.js";

/** The fake AI: it answers what the test put in line and keeps what it was sent. Nothing here can reach the real one. */
export type Said = Partial<AiReply> | { fails: FailureKind } | ((request: AiRequest) => Promise<Partial<AiReply>> | Partial<AiReply>);
export class FakeAi implements AiClient {
  sent: { request: AiRequest; model: string; seconds: number }[] = [];
  next: Said[] = [];
  async answer(request: AiRequest, o: { model: string; timeoutMs: number }): Promise<AiReply> {
    this.sent.push({ request, model: o.model, seconds: o.timeoutMs / 1000 });
    const said = this.next.shift() ?? ASKS;
    if (typeof said === "object" && "fails" in said) throw new AiFailure(said.fails);
    const reply = typeof said === "function" ? await said(request) : said;
    return { kind: "asks", language: "en", text: "", facts: [], usage: { input: 1000, output: 100 }, ...reply };
  }
}
export const ASKS: Partial<AiReply> = { kind: "asks", text: "Did you wait for the car?" };
export const FULL: Partial<AiReply> = { kind: "answer", text: "The address of this ride was not changed.", facts: ["general_test"] };
export const WORD = "bomb";

export const LIMITS = { answersPerTicket: 6, answersPerPersonDay: 1000, usdPerDay: 1000, usdPerMonth: 10_000, maxMessageChars: 1500, answerSeconds: 15, pauseAfterErrors: 50, pauseMinutes: 10 };

export function fakeAi(): FakeAi {
  const ai = new FakeAi();
  setSupportAi({ client: ai, danger: [`${WORD}*`], general: [{ id: "general_test", value: "A fact for the tests." }] });
  return ai;
}

/** Saves the whole AI page as a Super admin. */
export async function saveAi(owner: Admin, change: Json = {}): Promise<Json> {
  const now = (await owner.get("/admin/support/ai")).body;
  const res = await owner.put("/admin/support/ai", { expectedRev: now["rev"], countries: now["countries"], model: now["model"] ?? "claude-haiku-5-5", limits: now["limits"] ?? LIMITS, ...change });
  if (res.status !== 200) throw new Error(JSON.stringify(res.body));
  return res.body;
}

/** The AI's own lane, once. */
export const runAi = (sim: Sim, clock: () => Date = () => sim.clock.now) =>
  new TimerWorker(sim.db, { handlers: { [SUPPORT_AI]: supportAiHandler }, logger: { warn: () => undefined, error: () => undefined }, clock }).runDue(100, { kinds: [SUPPORT_AI] });
export const chores = (sim: Sim, now: Date = sim.clock.now) => sim.db.transaction().execute((trx) => runSupportChores(trx, now));
