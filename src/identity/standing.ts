import type { Executor } from "../db/db.js";
import { INFO_SESSION, type IdentityDatabase } from "./words.js";

/** Reads only, no import from the driver side: the checks (service.ts) and the sign-up lines (drivers/reminders.ts) share them. */

/** The same connection or transaction, with the tables of words.ts in its types. */
export const tables = (ex: Executor) => ex.withTables<Pick<IdentityDatabase, "identity_app_keys" | "identity_check_settings" | "identity_sessions">>();

/** The switch of one country; no row = off. */
export async function switchedOn(ex: Executor, country: string): Promise<boolean> {
  return (await tables(ex).selectFrom("identity_check_settings").select("enabled").where("country", "=", country).executeTakeFirst())?.enabled === true;
}

export type Standing = { approved: boolean; answeredAt: Date | null; failures: number; withSupport: boolean; ready: boolean };

/** Where the driver stands since the last answer of a person. */
export async function standingOf(ex: Executor, driverId: string): Promise<Standing> {
  const info = await ex.selectFrom("documents").select(["status", "reviewed_at"]).where("owner_kind", "=", "driver").where("owner_id", "=", driverId).where("type", "=", INFO_SESSION).executeTakeFirst();
  const answeredAt = info?.reviewed_at ?? null;
  let q = tables(ex).selectFrom("identity_sessions").select("result").where("driver_id", "=", driverId).where("result", "is not", null);
  if (answeredAt !== null) q = q.where("finished_at", ">", answeredAt);
  const results = (await q.execute()).map((s) => s.result);
  return { approved: info?.status === "approved", answeredAt, failures: results.filter((x) => x !== "ready").length, withSupport: results.includes("sent_to_support"), ready: results.includes("ready") };
}

/** A scan waits for a person: ready, or sent to support (reviewReasons). */
export const waitsForPerson = (standing: Standing): boolean => standing.ready || standing.withSupport;
