import { sql, type RawBuilder } from "kysely";
import type { Db, Executor } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { recordOp, solveRefusedAlert } from "./cardOps.js";
import "./cardSchema.js";
import type { StripeCardApi } from "./stripe.js";

/**
 * Company money plan, step 1: the safe stop. Owner 2026-10-29 (contract.json#fleetPayoutWhole): "We just send payout to
 * owner fleet". Until the company's payout is built, no money of a driver who belongs to a company (drivers.fleet_id) and
 * is not its owner (fleets.owner_driver_id) is sent to that driver: no card transfer, no held share, no "Mark as paid".
 * The payout waits as it is, with one admin alert, and goes on when they become the owner or leave. Read live every time:
 * nothing is stored on the driver or the payout.
 */
export const COMPANY_STOP_REASON = "payout_goes_to_company";
const ALERT = "company_payout_stop:";
const OVER = "company_stop_over";

/** SQL: the driver whose id is `driverId` (a column reference) is in a company and is not its owner. */
export const companyMemberSql = (driverId: RawBuilder<unknown>) =>
  sql<boolean>`EXISTS (SELECT 1 FROM drivers cd WHERE cd.driver_id = ${driverId} AND cd.fleet_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM fleets cf WHERE cf.fleet_id = cd.fleet_id AND cf.owner_driver_id = cd.driver_id))`;

export async function isCompanyMember(ex: Executor, driverId: string): Promise<boolean> {
  return (await sql<{ member: boolean }>`SELECT ${companyMemberSql(sql`${driverId}`)} AS member`.execute(ex)).rows[0]!.member;
}

/** 409 for a member; nothing for anyone else. */
export async function refuseCompanyMember(ex: Executor, driverId: string, message: string): Promise<void> {
  if (await isCompanyMember(ex, driverId)) throw new ApiError("conflict", message, { reason: COMPANY_STOP_REASON });
}

/* ---- a transfer claimed before the stop ---- */

/**
 * SQL: the transfer of `key` was claimed and may be at Stripe without being recorded here. A claim Stripe was asked about
 * and does not have carries a result ({ notSent }) while it is pending, so it is asked once and not every minute.
 */
export const maybeSentSql = (key: RawBuilder<unknown>) =>
  sql<boolean>`EXISTS (SELECT 1 FROM card_ops co WHERE co.op_key = ${key} AND ((co.status = 'done' AND co.stripe_id <> '') OR (co.status = 'pending' AND co.result IS NULL)))`;

/** The transfer of `key` if Stripe made it (recorded on its claim), else null. Never sends. */
export async function sentBefore(db: Db, card: StripeCardApi, key: string, now: Date): Promise<string | null> {
  const op = await db.selectFrom("card_ops").select(["status", "stripe_id", "result", "refusals", "lease_until"]).where("op_key", "=", key).executeTakeFirst();
  if (op?.status === "done") return op.stripe_id || null;
  // A send that may still run holds its lease: looked at again after it.
  if (op?.status !== "pending" || op.result !== null || (op.lease_until && op.lease_until > now)) return null;
  const found = await card.findTransferByGroup(key);
  if (!found) {
    await db.updateTable("card_ops").set({ result: JSON.stringify({ notSent: now.toISOString() }) }).where("op_key", "=", key).where("status", "=", "pending").execute();
    return null;
  }
  await recordOp(db, key, { id: found.id, ok: true }, now);
  if (op.refusals) await solveRefusedAlert(db, key, "card_job", now);
  return found.id;
}

/** Before a claim is sent (again): what Stripe answered during a stop no longer counts. */
export async function forgetNotSent(ex: Executor, key: string): Promise<void> {
  await ex.updateTable("card_ops").set({ result: null }).where("op_key", "=", key).where("status", "=", "pending").where("result", "is not", null).execute();
}

/* ---- the admin alert ---- */

/**
 * One alert per driver and company while money of theirs waits here (a payout above 0 or a held share). It closes by
 * itself when nothing waits any more and opens again when it does; one an admin closed stays closed.
 */
export async function companyStopAlerts(db: Executor, now: Date): Promise<void> {
  const waiting = sql`
    SELECT ${ALERT} || d.driver_id || ':' || d.fleet_id AS alert_key, d.driver_id, d.zone_ids[1] AS zone_id, f.name
      FROM drivers d LEFT JOIN fleets f ON f.fleet_id = d.fleet_id
     WHERE ${companyMemberSql(sql.ref("d.driver_id"))}
       AND (EXISTS (SELECT 1 FROM payouts p WHERE p.driver_id = d.driver_id AND p.status = 'pending' AND p.amount_minor > 0)
         OR EXISTS (SELECT 1 FROM card_transfer_items i WHERE i.driver_id = d.driver_id AND i.held AND i.outcome IS NULL))`;
  await sql`
    INSERT INTO card_alerts (alert_key, zone_id, driver_id, title, detail, created_at)
    SELECT w.alert_key, w.zone_id, w.driver_id, 'A company driver''s payout waits: the money goes to the company',
           left('This driver drives for the company ' || coalesce(w.name, '?') || ' and is not its owner, so nothing is sent to the driver. Nothing is lost: the payout goes on when the driver leaves the company or becomes its owner.', 500), ${now}
      FROM (${waiting}) w
    ON CONFLICT (alert_key) DO UPDATE SET solved_at = NULL, solved_by = NULL, created_at = excluded.created_at WHERE card_alerts.solved_by = ${OVER}`.execute(db);
  await sql`
    UPDATE card_alerts a SET solved_at = ${now}, solved_by = ${OVER}
     WHERE a.solved_at IS NULL AND a.alert_key LIKE ${`${ALERT}%`} AND NOT EXISTS (SELECT 1 FROM (${waiting}) w WHERE w.alert_key = a.alert_key)`.execute(db);
}
