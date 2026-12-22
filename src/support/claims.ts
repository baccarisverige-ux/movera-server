import { sql } from "kysely";
import { audit } from "../admin/audit.js";
import { ADMIN_ROLES, permissionsOf } from "../admin/permissions.js";
import { contract } from "../contract/contract.js";
import type { Trx } from "../db/db.js";

/**
 * Contract v0.18.231 (contract.json#supportDesk.adminState, autoFree.staffOff; owner 2026-12-22): who has a ticket,
 * since when, and who left it. Every place that gives, frees or ends a claim uses these fields.
 */
/** v0.18.231 (contract.json#supportDesk.fallbackCountry): whose a ticket with no zone and no country is. */
export const SUPPORT_FALLBACK_COUNTRY: string = (contract as unknown as { configDefaults: { supportFallbackCountry: string } }).configDefaults.supportFallbackCountry;
/** The roles whose staff may work on tickets. */
const SUPPORT_ROLES: readonly string[] = ADMIN_ROLES.filter((role) => permissionsOf(role).includes("support.reply"));

const NOT_LEFT = { left_at: null, left_reason: null, left_by: null } as const;

/** The ticket goes to this staff member now; a claim he already has keeps its time. */
export function givenTo(adminId: string, now: Date, before?: { assigned_admin_id?: string | null; taken_at?: Date | null }) {
  const same = before?.assigned_admin_id === adminId && before.taken_at;
  return { assigned_admin_id: adminId, taken_at: same ? before.taken_at! : now, ...NOT_LEFT };
}

/** The ticket is nobody's again and not finished. */
export function leftBy(adminId: string, reason: "left" | "auto" | "staff_off", now: Date) {
  return { assigned_admin_id: null, taken_at: null, left_at: now, left_reason: reason, left_by: adminId };
}

/** Solved or closed: nobody has it and nothing is left to finish. */
export const CLAIM_OVER = { assigned_admin_id: null, taken_at: null, ...NOT_LEFT } as const;

type Held = { ticket_id: string; zone_id: string | null; assigned_admin_id: string };

/** Frees a locked ticket by itself (the system in the audit log). */
export async function freeBySystem(trx: Trx, t: Held, reason: "auto" | "staff_off", now: Date, minutes?: number): Promise<void> {
  await trx.updateTable("support_tickets").set({ ...leftBy(t.assigned_admin_id, reason, now), updated_at: now }).where("ticket_id", "=", t.ticket_id).execute();
  await audit(trx, { adminId: null, action: "ticket.auto_free", targetType: "ticket", targetId: t.ticket_id, zoneId: t.zone_id, detail: { before: t.assigned_admin_id, reason, ...(minutes === undefined ? {} : { minutes }) }, at: now });
}

/** Before a staff account is locked for a change: his tickets first, the order in which requests lock (ticket, then staff). */
export async function lockHeldTickets(trx: Trx, adminId: string): Promise<void> {
  await trx.selectFrom("support_tickets").select("ticket_id").where("assigned_admin_id", "=", adminId).where("status", "in", ["open", "pending"]).orderBy("ticket_id").forUpdate().execute();
}

/**
 * staff_off: the open and pending tickets of staff who are switched off, have no support.reply or no longer cover the
 * ticket (its zone; without a zone a zone in its country). One staff member (his role was changed just now), or all
 * (the 30-second sweep: an account changed in the database). A ticket a request works on now waits for the next sweep.
 */
export async function freeStaffOff(trx: Trx, now: Date, adminId?: string): Promise<number> {
  const { rows } = await sql<Held>`
    SELECT t.ticket_id, t.zone_id, t.assigned_admin_id
      FROM support_tickets t JOIN admins a ON a.admin_id = t.assigned_admin_id
     WHERE t.status IN ('open', 'pending') ${adminId === undefined ? sql`` : sql`AND a.admin_id = ${adminId}`}
       AND NOT (a.active AND a.role = ANY(${SUPPORT_ROLES}::text[])
         AND (a.zone_ids IS NULL OR '*' = ANY(a.zone_ids) OR (t.zone_id IS NOT NULL AND t.zone_id = ANY(a.zone_ids))
           OR (t.zone_id IS NULL AND EXISTS (SELECT 1 FROM zones z WHERE z.country = coalesce(t.country, ${SUPPORT_FALLBACK_COUNTRY}) AND z.zone_id = ANY(a.zone_ids)))))
     ORDER BY t.ticket_id
       FOR UPDATE OF t SKIP LOCKED`.execute(trx);
  for (const t of rows) await freeBySystem(trx, t, "staff_off", now);
  return rows.length;
}
