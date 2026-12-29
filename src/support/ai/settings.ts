import type { Principal } from "../../auth/guard.js";
import type { Executor, Trx } from "../../db/db.js";
import { ApiError, badRequest, notFound } from "../../http/errors.js";
import { audit } from "../../admin/audit.js";
import * as desk from "../desk.js";
import { MODELS } from "./client.js";
import { supportAi } from "./parts.js";

/**
 * Contract 0.18.323 (contract.json#supportDesk.aiFirst.settings): the switch per country, the model, the limits and the
 * test list. Only a Super admin; every change is in the audit log. Every country is off, the model and the limits are
 * empty and nobody is on the test list until a Super admin says otherwise. Apart from the support settings, so an older
 * admin page that saves those cannot change this.
 */
export type AiLimits = {
  /** Answers of the AI in one conversation; the last one must be a full answer. */
  answersPerTicket: number;
  /** One person, the last 24 hours. */
  answersPerPersonDay: number;
  /** Everybody together, the calendar day and month (UTC). */
  usdPerDay: number;
  usdPerMonth: number;
  /** A longer message of the person goes to a person. */
  maxMessageChars: number;
  /** After this long a person takes over. */
  answerSeconds: number;
  /** So many failed calls in a row: no new chat for the AI for so long. */
  pauseAfterErrors: number;
  pauseMinutes: number;
};
const RANGES: Record<keyof AiLimits, { max: number; whole: boolean }> = {
  answersPerTicket: { max: 50, whole: true }, answersPerPersonDay: { max: 1000, whole: true }, usdPerDay: { max: 1000, whole: false }, usdPerMonth: { max: 10_000, whole: false },
  maxMessageChars: { max: 5000, whole: true }, answerSeconds: { max: 60, whole: true }, pauseAfterErrors: { max: 100, whole: true }, pauseMinutes: { max: 1440, whole: true },
};
export type AiSettings = { rev: number; countries: Record<string, boolean>; model: string | null; limits: AiLimits | null };
type Person = "rider" | "driver";

export async function aiSettings(ex: Executor): Promise<AiSettings> {
  const row = await ex.selectFrom("support_ai_settings").select(["rev", "doc"]).where("id", "=", "all").executeTakeFirst();
  const doc = (row?.doc ?? {}) as Partial<AiSettings>;
  return { rev: row?.rev ?? 0, countries: Object.fromEntries(desk.SUPPORT_COUNTRIES.map((c) => [c, doc.countries?.[c] === true])), model: doc.model ?? null, limits: doc.limits ?? null };
}

export type ReadySettings = AiSettings & { model: string; limits: AiLimits };
/** What is missing before the AI can answer anybody. */
export function missingParts(s: Pick<AiSettings, "model" | "limits">): string[] {
  const { client, hasList } = supportAi();
  return [...(client ? [] : ["key"]), ...(hasList ? [] : ["danger_words"]), ...(s.model && MODELS[s.model] ? [] : ["model"]), ...(s.limits ? [] : ["limits"])];
}
export const isReady = (s: AiSettings): s is ReadySettings => missingParts(s).length === 0;

function assertSuper(who: Principal): void {
  if (who.role !== "super") throw new ApiError("forbidden", "Only a super admin can read or change the AI of the support chat.", { reason: "super_admin_only" });
}

async function page(ex: Executor) {
  const s = await aiSettings(ex);
  const testers = await ex.selectFrom("support_ai_testers").selectAll().orderBy("added_at").orderBy("person_id").execute();
  const missing = missingParts(s);
  return { ...s, ready: missing.length === 0, missing, models: Object.keys(MODELS), testers: testers.map((t) => ({ person: t.person, personId: t.person_id, addedBy: t.added_by, addedAt: t.added_at.toISOString() })) };
}
export async function adminGetAi(ex: Executor, who: Principal) {
  assertSuper(who);
  return page(ex);
}

function checkedLimits(l: AiLimits): AiLimits {
  for (const [key, { max, whole }] of Object.entries(RANGES) as [keyof AiLimits, { max: number; whole: boolean }][]) {
    const v = l[key];
    if (typeof v !== "number" || !(v > 0) || v > max || (whole && !Number.isInteger(v))) throw badRequest(`${key} is a ${whole ? "whole " : ""}number above 0 and at most ${max}.`, "invalid_body");
  }
  if (l.usdPerDay > l.usdPerMonth) throw badRequest("The day cannot cost more than the month.", "invalid_body");
  return l;
}

export async function adminPutAi(trx: Trx, who: Principal, body: { expectedRev: number; countries: Record<string, boolean>; model: string | null; limits: AiLimits | null }, now: Date) {
  assertSuper(who);
  if (Object.keys(body.countries).sort().join() !== [...desk.SUPPORT_COUNTRIES].sort().join()) throw badRequest("Every country once.", "invalid_body");
  if (body.model !== null && !MODELS[body.model]) throw badRequest("Unknown model.", "invalid_body");
  const after = { countries: body.countries, model: body.model, limits: body.limits === null ? null : checkedLimits(body.limits) };
  await trx.insertInto("support_ai_settings").values({ id: "all", rev: 0, doc: "{}", updated_at: now, updated_by: null }).onConflict((oc) => oc.column("id").doNothing()).execute();
  await trx.selectFrom("support_ai_settings").select("rev").where("id", "=", "all").forUpdate().executeTakeFirstOrThrow();
  const { rev, ...before } = await aiSettings(trx);
  if (rev !== body.expectedRev) throw new ApiError("version_mismatch", "Someone saved these settings first. Load them again.");
  const missing = missingParts(after);
  if (missing.length > 0 && Object.values(after.countries).includes(true)) throw new ApiError("invalid_transition", "The AI cannot be switched on yet.", { reason: "ai_not_ready", details: missing });
  await trx.updateTable("support_ai_settings").set({ doc: JSON.stringify(after), rev: rev + 1, updated_at: now, updated_by: who.subjectId }).where("id", "=", "all").execute();
  await audit(trx, { adminId: who.subjectId, action: "support.ai_settings", targetType: "support_settings", targetId: "ai", detail: { before, after }, at: now });
  return page(trx);
}

export async function adminTester(trx: Trx, who: Principal, t: { person: Person; personId: string }, on: boolean, now: Date) {
  assertSuper(who);
  if (on) {
    const there = t.person === "rider"
      ? await trx.selectFrom("riders").select("rider_id").where("rider_id", "=", t.personId).executeTakeFirst()
      : await trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", t.personId).executeTakeFirst();
    if (!there) throw notFound("No such person.", `${t.person}_not_found`);
  }
  const changed = on
    ? await trx.insertInto("support_ai_testers").values({ person: t.person, person_id: t.personId, added_by: who.subjectId, added_at: now }).onConflict((oc) => oc.columns(["person", "person_id"]).doNothing()).returning("person_id").executeTakeFirst()
    : await trx.deleteFrom("support_ai_testers").where("person", "=", t.person).where("person_id", "=", t.personId).returning("person_id").executeTakeFirst();
  if (changed) await audit(trx, { adminId: who.subjectId, action: on ? "support.ai_tester_add" : "support.ai_tester_remove", targetType: t.person, targetId: t.personId, detail: {}, at: now });
  return page(trx);
}
