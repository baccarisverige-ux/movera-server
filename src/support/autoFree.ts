import { sql } from "kysely";
import type { Trx } from "../db/db.js";
import { freeBySystem } from "./claims.js";
import { AUTO_FREE, savedSettings, SUPPORT_FALLBACK_COUNTRY } from "./desk.js";

/**
 * Contract v0.18.231 (contract.json#supportDesk.autoFree; owner 2026-12-22): a chat somebody took is free again when the
 * person wrote and got no answer for the country's minutes, counted from the later of the person's oldest unanswered
 * message and the claim. Run by the support chores; a ticket a request works on now waits for the next one.
 */
export async function freeUnanswered(trx: Trx, now: Date): Promise<number> {
  const minutesOf = new Map((await savedSettings(trx)).map((s) => [s.country, s.autoFreeMinutes]));
  const shortest = Math.min(AUTO_FREE.default, ...minutesOf.values());
  const { rows } = await sql<{ ticket_id: string; country: string; since: Date }>`
    SELECT t.ticket_id, coalesce(z.country, t.country, ${SUPPORT_FALLBACK_COUNTRY}) AS country, greatest(t.waiting_since, t.taken_at) AS since
      FROM support_tickets t LEFT JOIN zones z ON z.zone_id = t.zone_id
     WHERE t.status = 'open' AND t.assigned_admin_id IS NOT NULL
       AND t.waiting_since <= ${new Date(now.getTime() - shortest * 60_000)}
     ORDER BY t.waiting_since, t.ticket_id`.execute(trx);
  let freed = 0;
  for (const r of rows) {
    const minutes = minutesOf.get(r.country) ?? AUTO_FREE.default;
    const latest = new Date(now.getTime() - minutes * 60_000);
    if (r.since > latest) continue;
    // Read again under the lock: an answer or a new claim in between keeps the ticket.
    const t = (await sql<{ ticket_id: string; zone_id: string | null; assigned_admin_id: string }>`
      SELECT ticket_id, zone_id, assigned_admin_id FROM support_tickets
       WHERE ticket_id = ${r.ticket_id} AND status = 'open' AND assigned_admin_id IS NOT NULL AND greatest(waiting_since, taken_at) <= ${latest} AND waiting_since IS NOT NULL
         FOR UPDATE SKIP LOCKED`.execute(trx)).rows[0];
    if (t === undefined) continue;
    await freeBySystem(trx, t, "auto", now, minutes);
    freed++;
  }
  return freed;
}
