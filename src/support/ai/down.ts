import { sql } from "kysely";
import type { Executor } from "../../db/db.js";
import { type FailureKind, mostItCosts } from "./client.js";
import { aiSettings, isReady, missingParts, type ReadySettings } from "./settings.js";

/**
 * Contract 0.18.323 (contract.json#supportDesk.aiFirst.down): when the AI does not work. The person notices nothing (his
 * chat is today's chat), so staff are told by one alert (alerts/detector.ts supportAiCauses).
 */
const FAILED: readonly string[] = ["slow", "key", "credits", "refused", "form", "error"] satisfies FailureKind[];
/** One of these is enough: the next call fails the same way. */
const AT_ONCE: readonly string[] = ["key", "credits"];

/** Is the money of the day or the month (UTC) used up, the next call included? */
export async function moneyUsed(ex: Executor, s: ReadySettings, now: Date): Promise<boolean> {
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const spent = await ex.selectFrom("support_ai_calls").select([sql<string>`coalesce(sum(cost_microusd), 0)`.as("month"), sql<string>`coalesce(sum(cost_microusd) FILTER (WHERE booked_at >= ${day}), 0)`.as("day")]).where("booked_at", ">=", month).executeTakeFirstOrThrow();
  const next = mostItCosts(s.model);
  return Number(spent.day) + next > s.limits.usdPerDay * 1e6 || Number(spent.month) + next > s.limits.usdPerMonth * 1e6;
}
/** The newest failed calls when as many in a row failed as pause the AI, newest first; else none. */
async function failedInRow(ex: Executor, s: ReadySettings, enough = s.limits.pauseAfterErrors): Promise<{ result: string | null; ended_at: Date | null }[]> {
  const last = await ex.selectFrom("support_ai_calls").select(["result", "ended_at"]).where("ended_at", "is not", null).where("result", "!=", "dropped").orderBy("ended_at", "desc").limit(enough).execute();
  return last.length === enough && last.every((c) => FAILED.includes(c.result ?? "")) ? last : [];
}
export async function pausedNow(ex: Executor, s: ReadySettings, now: Date): Promise<boolean> {
  const [newest] = await failedInRow(ex, s);
  return newest !== undefined && newest.ended_at!.getTime() > now.getTime() - s.limits.pauseMinutes * 60_000;
}

export type Down = "key" | "credits" | "slow" | "error" | "money" | "setting";
/** Why the AI answers nobody, and the countries where it is on ("all" = only people on the test list have it); null = it works or is off. */
export async function aiDown(ex: Executor, now: Date): Promise<{ why: Down; countries: string[] | "all" } | null> {
  const s = await aiSettings(ex);
  const on = Object.keys(s.countries).filter((c) => s.countries[c]);
  if (on.length === 0 && !(await ex.selectFrom("support_ai_testers").select("person_id").limit(1).executeTakeFirst())) return null;
  const countries = on.length > 0 ? on : ("all" as const);
  if (!isReady(s)) return { why: missingParts(s).includes("key") ? "key" : "setting", countries };
  if (await moneyUsed(ex, s, now)) return { why: "money", countries };
  const [newest] = await failedInRow(ex, s, 1);
  if (!newest) return null;
  const why = newest.result!;
  if (AT_ONCE.includes(why)) return { why: why as Down, countries };
  return (await failedInRow(ex, s)).length > 0 ? { why: why === "slow" ? "slow" : "error", countries } : null;
}
