import { sql } from "kysely";
import type { Principal } from "../auth/guard.js";
import { contract } from "../contract/contract.js";
import type { Executor, Trx } from "../db/db.js";
import { newId } from "../ids.js";
import { cursorOf, readCursor } from "../admin/lists.js";
import { adminMasksDrivers, adminMasksRiders } from "../admin/masking.js";
import { pokeAlerts } from "../alerts/detector.js";
import * as desk from "../support/desk.js";
import { deletionSetting } from "./deletion.js";

/**
 * v0.18.188 (contract.json#deletionFollowUp; owner 2026-11-29 "safe way" + "add a section in admin for drivers' and
 * riders' deleted account history"): the driver's direct delete stays as it is and opens ONE follow-up ticket of the
 * server-only category account_deletion (support follows up; it cannot block or undo the deletion), and the admin
 * history of every driver and rider deletion. Never the phone number; no name after the erase.
 */

export const DELETION_CATEGORY: string = (contract as unknown as { deletionFollowUp: { category: string } }).deletionFollowUp.category;
const DAY_MS = 86_400_000;

/** Called by requestAccountDeletion in its transaction, only on the driver's FIRST request (a repeat returns before). */
export async function openDeletionTicket(trx: Trx, driverId: string, now: Date, eraseDueAt: string): Promise<string> {
  const existing = await trx.selectFrom("support_tickets").select("ticket_id").where("driver_id", "=", driverId).where("category", "=", DELETION_CATEGORY).executeTakeFirst();
  if (existing) return existing.ticket_id;
  const driver = await trx.selectFrom("drivers").select(["zone_ids", "country"]).where("driver_id", "=", driverId).executeTakeFirst();
  const zoneId = driver?.zone_ids?.[0] ?? null;
  const ticketId = newId("tkt", now.getTime());
  await trx
    .insertInto("support_tickets")
    .values({
      ticket_id: ticketId,
      opened_by: "driver",
      rider_id: null,
      driver_id: driverId,
      trip_id: null,
      zone_id: zoneId,
      country: (await desk.countryOfZone(trx, zoneId)) ?? driver?.country ?? null,
      category: DELETION_CATEGORY,
      subject: "Radera mitt konto",
      priority: "normal",
      created_at: now,
      updated_at: now,
      last_message_at: now,
    })
    .execute();
  const text = `Account deletion requested ${now.toISOString()} in the driver app. The account is closed; personal data is erased from ${eraseDueAt.slice(0, 10)}. Follow-up only: debts, documents, money owed.`;
  await trx.insertInto("ticket_messages").values({ message_id: newId("tmg", now.getTime()), ticket_id: ticketId, sender: "driver", admin_id: null, text, at: now }).execute();
  await desk.refreshWaiting(trx, ticketId);
  await pokeAlerts(trx, now);
  return ticketId;
}

export type HistoryQuery = { kind: "driver" | "rider"; from?: string; to?: string; country?: string; zoneId?: string; cursor?: string; limit: number };
type Row = { id: string; first_name: string; requested: Date; erased_at: Date | null; country: string | null; zone_id: string | null };

export const CSV_COLUMNS = ["accountKind", "accountId", "requestedAt", "startedBy", "status", "eraseDueAt", "daysLeft", "erasedAt", "country", "firstName", "ticketId", "keptTrips", "keptEarningsEntries", "keptWalletEntries", "keptDebts"] as const;

async function eraseAfterDays(ex: Executor, country: string | null): Promise<number> {
  return (await deletionSetting(ex, country)).eraseAfterDays;
}

/** GET /admin/deleted-accounts: newest request first, cursor pages (requestedAt|id). */
export async function deletedAccounts(ex: Executor, who: Principal, q: HistoryQuery, now: Date) {
  const from = q.from ? new Date(`${q.from}T00:00:00Z`) : null;
  const to = q.to ? new Date(new Date(`${q.to}T00:00:00Z`).getTime() + DAY_MS) : null;
  const after = q.cursor ? readCursor(q.cursor) : null;
  // A rider's country / zone: the zone of the last trip (else SE), as the support desk reads it.
  const base =
    q.kind === "driver"
      ? sql<Row>`SELECT d.driver_id AS id, d.first_name, d.deletion_requested_at AS requested, d.erased_at, d.country,
            d.zone_ids[1] AS zone_id, d.zone_ids AS zones FROM drivers d WHERE d.deletion_requested_at IS NOT NULL`
      : sql<Row>`SELECT r.rider_id AS id, r.first_name, r.deletion_requested_at AS requested, r.erased_at,
            coalesce(z.country, 'SE') AS country, lt.zone_id, ARRAY[lt.zone_id] AS zones FROM riders r
          LEFT JOIN LATERAL (SELECT t.zone_id FROM trips t WHERE t.rider_id = r.rider_id ORDER BY t.created_at DESC LIMIT 1) lt ON true
          LEFT JOIN zones z ON z.zone_id = lt.zone_id
          WHERE r.deletion_requested_at IS NOT NULL`;
  const rows = (
    await sql<Row>`SELECT * FROM (${base}) a WHERE true
      ${from ? sql`AND a.requested >= ${from}` : sql``}
      ${to ? sql`AND a.requested < ${to}` : sql``}
      ${q.country ? sql`AND a.country = ${q.country}` : sql``}
      ${q.zoneId ? sql`AND ${q.zoneId} = ANY(a.zones)` : sql``}
      ${after ? sql`AND (a.requested, a.id) < (${after.at}, ${after.id})` : sql``}
      ORDER BY a.requested DESC, a.id DESC LIMIT ${q.limit + 1}`.execute(ex)
  ).rows;
  const page = rows.slice(0, q.limit);
  const masked = q.kind === "driver" ? adminMasksDrivers(who) : adminMasksRiders(who);
  const items = [];
  for (const r of page) {
    const due = new Date(r.requested.getTime() + (await eraseAfterDays(ex, q.kind === "driver" ? r.country : null)) * DAY_MS);
    const ticket = q.kind === "driver"
      ? await ex.selectFrom("support_tickets").select("ticket_id").where("driver_id", "=", r.id).where("category", "=", DELETION_CATEGORY).orderBy("created_at").executeTakeFirst()
      : undefined;
    const count = async (query: ReturnType<typeof sql<{ n: number }>>) => (await query.execute(ex)).rows[0]?.n ?? 0;
    const kept = {
      trips: await count(q.kind === "driver" ? sql<{ n: number }>`SELECT count(*)::int AS n FROM trips WHERE driver_id = ${r.id}` : sql<{ n: number }>`SELECT count(*)::int AS n FROM trips WHERE rider_id = ${r.id}`),
      earningsEntries: q.kind === "driver" ? await count(sql<{ n: number }>`SELECT count(*)::int AS n FROM earnings_entries WHERE driver_id = ${r.id}`) : 0,
      walletEntries: q.kind === "rider" ? await count(sql<{ n: number }>`SELECT count(*)::int AS n FROM wallet_entries WHERE rider_id = ${r.id}`) : 0,
      debts: await count(sql<{ n: number }>`SELECT count(*)::int AS n FROM kept_debts WHERE account_kind = ${q.kind} AND account_id = ${r.id}`),
    };
    const erased = r.erased_at !== null;
    items.push({
      accountKind: q.kind,
      accountId: r.id,
      requestedAt: r.requested.toISOString(),
      startedBy: "person" as const,
      status: erased ? ("erased" as const) : ("closed" as const),
      eraseDueAt: due.toISOString(),
      ...(erased ? { erasedAt: r.erased_at!.toISOString() } : { daysLeft: Math.max(0, Math.ceil((due.getTime() - now.getTime()) / DAY_MS)) }),
      ...(r.country ? { country: r.country } : {}),
      ...(!erased && !masked && r.first_name ? { firstName: r.first_name } : {}),
      ...(ticket ? { ticketId: ticket.ticket_id } : {}),
      kept,
    });
  }
  const last = page[page.length - 1];
  return { items, ...(rows.length > q.limit && last ? { nextCursor: cursorOf(last.requested, last.id) } : {}) };
}

const cell = (v: unknown) => {
  const s = v === undefined || v === null ? "" : String(v);
  return /[",\r\n]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function csvLine(item: Awaited<ReturnType<typeof deletedAccounts>>["items"][number]): string {
  const i = item as Record<string, unknown> & { kept: Record<string, number> };
  return [i.accountKind, i.accountId, i.requestedAt, i.startedBy, i.status, i.eraseDueAt, i.daysLeft, i.erasedAt, i.country, i.firstName, i.ticketId, i.kept.trips, i.kept.earningsEntries, i.kept.walletEntries, i.kept.debts].map(cell).join(",");
}
