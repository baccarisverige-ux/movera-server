import { sql, type RawBuilder } from "kysely";
import { audit } from "../admin/audit.js";
import type { Db, Executor, Trx } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { recordOp, solveRefusedAlert } from "./cardOps.js";
import "./cardSchema.js";
import type { StripeCardApi } from "./stripe.js";

/**
 * Company money plan, step 1: the safe stop. Owner 2026-10-29 (contract.json#fleetPayoutWhole): "We just send payout to
 * owner fleet". Until the company's payout is built, no money of a driver who belongs to a company (drivers.fleet_id) and
 * is not its owner (fleets.owner_driver_id) is sent to that driver: no card transfer, no held share, no "Mark as paid".
 * The payout waits as it is, with one admin alert, and goes on when they become the owner. Membership is read live every
 * time. When they leave, the money earned in the company stays the company's: holdLeavingMember below.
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

/** SQL: money of the driver waits here: a payout above 0, a held share, or (`unpaid`) earnings not in a payout yet. */
const moneyWaits = (driverId: RawBuilder<unknown>, unpaid: boolean) => sql<boolean>`(
  EXISTS (SELECT 1 FROM payouts p WHERE p.driver_id = ${driverId} AND p.status IN ('pending', 'pending_approval') AND p.amount_minor > 0)
  OR EXISTS (SELECT 1 FROM card_transfer_items i WHERE i.driver_id = ${driverId} AND i.held AND i.outcome IS NULL)
  ${unpaid ? sql`OR EXISTS (SELECT 1 FROM earnings_entries e WHERE e.driver_id = ${driverId} AND e.payout_id IS NULL GROUP BY e.currency HAVING sum(e.amount_minor - coalesce(e.cash_minor, 0)) > 0)` : sql``})`;

/**
 * One alert per driver and company while money of theirs waits here (a payout above 0 or a held share). It closes by
 * itself when nothing waits any more and opens again when it does; one an admin closed stays closed. The alert of a driver
 * who left (holdLeavingMember) stays open until their payout hold is released.
 */
export async function companyStopAlerts(db: Executor, now: Date): Promise<void> {
  const waiting = sql`
    SELECT ${ALERT} || d.driver_id || ':' || d.fleet_id AS alert_key, d.driver_id, d.zone_ids[1] AS zone_id,
           left('This driver drives for the company ' || coalesce(f.name, '?') || ' and is not its owner, so nothing is sent to the driver. Nothing is lost: the money waits until the company''s payout is built or an admin decides.', 500) AS detail
      FROM drivers d LEFT JOIN fleets f ON f.fleet_id = d.fleet_id
     WHERE ${companyMemberSql(sql.ref("d.driver_id"))} AND ${moneyWaits(sql.ref("d.driver_id"), false)}`;
  await sql`
    INSERT INTO card_alerts (alert_key, zone_id, driver_id, title, detail, created_at)
    SELECT w.alert_key, w.zone_id, w.driver_id, 'A company driver''s payout waits: the money goes to the company', w.detail, ${now} FROM (${waiting}) w
    ON CONFLICT (alert_key) DO UPDATE SET solved_at = NULL, solved_by = NULL, title = excluded.title, detail = excluded.detail, created_at = excluded.created_at
     WHERE card_alerts.solved_by = ${OVER} OR (card_alerts.solved_at IS NULL AND card_alerts.detail IS DISTINCT FROM excluded.detail)`.execute(db);
  await sql`
    UPDATE card_alerts a SET solved_at = ${now}, solved_by = ${OVER}
     WHERE a.solved_at IS NULL AND a.alert_key LIKE ${`${ALERT}%`}
       AND NOT EXISTS (SELECT 1 FROM (${waiting}) w WHERE w.alert_key = a.alert_key)
       AND NOT EXISTS (SELECT 1 FROM drivers h WHERE h.driver_id = a.driver_id AND h.payout_hold_at IS NOT NULL AND a.alert_key <> ${ALERT} || h.driver_id || ':' || coalesce(h.fleet_id, ''))`.execute(db);
}

/* ---- leaving the company ---- */

const HOLD_REASON_MAX = 300;

/**
 * A driver leaves a company that is not theirs (or is removed), in that transaction, driver row locked, BEFORE fleet_id
 * changes. Money earned there is the company's (owner 2026-10-29): when some waits, also this week's that is in no payout
 * yet, their payouts are paused with the admin's own payout hold and the alert stays open; an admin decides and releases.
 * A hold that is already set keeps its reason, who and when; the company's reason is added after it.
 */
export async function holdLeavingMember(trx: Trx, driverId: string, now: Date): Promise<void> {
  if (!(await isCompanyMember(trx, driverId))) return;
  const waits = await sql<{ waits: boolean }>`SELECT ${moneyWaits(sql`${driverId}`, true)} AS waits`.execute(trx);
  if (!waits.rows[0]!.waits) return;
  const driver = await trx.selectFrom("drivers as d").innerJoin("fleets as f", "f.fleet_id", "d.fleet_id").select(["d.fleet_id", "d.zone_ids", "d.payout_hold_at", "d.payout_hold_reason", "f.name"]).where("d.driver_id", "=", driverId).executeTakeFirstOrThrow();
  const left = `left company ${driver.name.slice(0, 200)} with money earned there`;
  const both = `${driver.payout_hold_reason ?? ""} · ${left}`;
  // No room for both: the older reason stays whole, the alert below still names the company.
  if (driver.payout_hold_at === null) await trx.updateTable("drivers").set({ payout_hold_at: now, payout_hold_reason: left, payout_hold_by: "system" }).where("driver_id", "=", driverId).execute();
  else if (both.length <= HOLD_REASON_MAX) await trx.updateTable("drivers").set({ payout_hold_reason: both }).where("driver_id", "=", driverId).execute();
  const zoneId = driver.zone_ids[0] ?? null;
  await audit(trx, { adminId: null, action: "payout.hold", targetType: "driver", targetId: driverId, zoneId, detail: { reason: left, fleetId: driver.fleet_id, alreadyHeld: driver.payout_hold_at !== null }, at: now });
  const alert = {
    zone_id: zoneId,
    title: "A driver left a company with money earned there: the payouts are paused",
    detail: `This driver left the company ${driver.name.slice(0, 200)} while money earned there waited. It belongs to the company, so nothing is sent. An admin decides, then releases the payout pause on the driver's profile.`,
    created_at: now,
    solved_at: null,
    solved_by: null,
  };
  await trx.insertInto("card_alerts").values({ alert_key: `${ALERT}${driverId}:${driver.fleet_id}`, driver_id: driverId, trip_id: null, ...alert }).onConflict((oc) => oc.column("alert_key").doUpdateSet(alert)).execute();
}
