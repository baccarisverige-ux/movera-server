import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import { badRequest } from "../http/errors.js";

/**
 * v0.18.213 draft (contract.json#promotions.dates): start and end are typed in the ZONE's local time ("2026-12-24T18:00")
 * and stored both as typed and as the instant they mean in that time zone (summer / winter time included). The
 * database does the conversion (the same IANA data as the rest of the server's local-time rules).
 */
const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

export async function localToInstant(ex: Executor, local: string, timeZone: string): Promise<Date> {
  // Checked before the database sees it (a failing statement would end the caller's transaction).
  const parsed = new Date(`${local}:00Z`);
  const real = LOCAL.test(local) && !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(local);
  if (!real) throw badRequest("Start and end are a local date and time (YYYY-MM-DDTHH:mm).", "promotion_dates_invalid");
  if (!validTimeZone(timeZone)) throw badRequest("The zone's time zone is not known.", "promotion_dates_invalid");
  const row = await sql<{ at: Date }>`SELECT (${local}::timestamp AT TIME ZONE ${timeZone}) AS at`.execute(ex);
  return row.rows[0]!.at;
}

function validTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Both ends; the end must come after the start. */
export async function windowOf(ex: Executor, startsLocal: string, endsLocal: string, timeZone: string): Promise<{ startsAt: Date; endsAt: Date }> {
  const startsAt = await localToInstant(ex, startsLocal, timeZone);
  const endsAt = await localToInstant(ex, endsLocal, timeZone);
  if (endsAt.getTime() <= startsAt.getTime()) throw badRequest("The end must come after the start.", "promotion_dates_invalid");
  return { startsAt, endsAt };
}
