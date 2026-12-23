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
 * time. A payout whose period ended before they joined is their own and goes on (companyPayoutSql). When they leave, the money earned in the company stays the company's: holdLeavingMember below.
 */
export const COMPANY_STOP_REASON = "payout_goes_to_company";
const ALERT = "company_payout_stop:";
const OVER = "company_stop_over";
const LEFT_TITLE = "A driver left a company with money earned there: the payouts are paused";

/** SQL: the driver whose id is `driverId` (a column reference) is in a company and is not its owner. */
export const companyMemberSql = (driverId: RawBuilder<unknown>) =>
  sql<boolean>`EXISTS (SELECT 1 FROM drivers cd WHERE cd.driver_id = ${driverId} AND cd.fleet_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM fleets cf WHERE cf.fleet_id = cd.fleet_id AND cf.owner_driver_id = cd.driver_id))`;

/**
 * SQL: the payout `payoutId` is the company's and waits: its driver is a member, and its period did not end before they
 * joined (drivers.fleet_linked_at). The week of joining is mixed and waits; so does every payout when no joining time is
 * known. A held share follows its payout.
 */
export const companyPayoutSql = (payoutId: RawBuilder<unknown>) =>
  sql<boolean>`EXISTS (SELECT 1 FROM payouts cp JOIN drivers cj ON cj.driver_id = cp.driver_id WHERE cp.payout_id = ${payoutId} AND (cp.period_end <= cj.fleet_linked_at) IS NOT TRUE AND ${companyMemberSql(sql.ref("cp.driver_id"))})`;

/**
 * L-COMPANY-RELEASE-ALL (Fable L 2026-12-23): SQL: the payout `payoutId` covers time of a stay in a company the driver left
 * (the leaving's audit line, holdLeavingMember: from the joining, unknown = always, to the leaving). Such money stays the
 * company's: never sent to the driver, also after an admin releases the pause; an admin may close it as paid outside to
 * the company (Mark as paid). The driver's own money (outside every stay) goes after the release.
 */
export const leftCompanyPayoutSql = (payoutId: RawBuilder<unknown>) =>
  sql<boolean>`EXISTS (SELECT 1 FROM payouts lp JOIN admin_audit la ON la.action = 'payout.hold' AND la.target_type = 'driver' AND la.target_id = lp.driver_id AND la.admin_id IS NULL AND la.detail->>'fleetId' IS NOT NULL
    WHERE lp.payout_id = ${payoutId} AND lp.period_start < la.at AND (la.detail->>'joinedAt' IS NULL OR lp.period_end > (la.detail->>'joinedAt')::timestamptz))`;

/** SQL: nothing of the payout `payoutId` may be sent to the driver: the company's now (companyPayoutSql) or of a company they left. */
export const companySendStopSql = (payoutId: RawBuilder<unknown>) => sql<boolean>`(${companyPayoutSql(payoutId)} OR ${leftCompanyPayoutSql(payoutId)})`;

export async function isCompanySendStopped(ex: Executor, payoutId: string): Promise<boolean> {
  return (await sql<{ stop: boolean }>`SELECT ${companySendStopSql(sql`${payoutId}`)} AS stop`.execute(ex)).rows[0]!.stop;
}

export async function isCompanyPayout(ex: Executor, payoutId: string): Promise<boolean> {
  return (await sql<{ company: boolean }>`SELECT ${companyPayoutSql(sql`${payoutId}`)} AS company`.execute(ex)).rows[0]!.company;
}

export async function isCompanyMember(ex: Executor, driverId: string): Promise<boolean> {
  return (await sql<{ member: boolean }>`SELECT ${companyMemberSql(sql`${driverId}`)} AS member`.execute(ex)).rows[0]!.member;
}

/** 409 for a member; nothing for anyone else. */
export async function refuseCompanyMember(ex: Executor, driverId: string, message: string): Promise<void> {
  if (await isCompanyMember(ex, driverId)) throw new ApiError("conflict", message, { reason: COMPANY_STOP_REASON });
}

/** 409 for a payout that is the company's; nothing for any other. */
export async function refuseCompanyPayout(ex: Executor, payoutId: string, message: string): Promise<void> {
  if (await isCompanyPayout(ex, payoutId)) throw new ApiError("conflict", message, { reason: COMPANY_STOP_REASON });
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

/** SQL: money of the company waits with this member: a payout above 0, a held share, or (`unpaid`) earnings in no payout yet. */
const moneyWaits = (driverId: RawBuilder<unknown>, unpaid: boolean) => sql<boolean>`(
  EXISTS (SELECT 1 FROM payouts p WHERE p.driver_id = ${driverId} AND p.status IN ('pending', 'pending_approval') AND p.amount_minor > 0 AND ${companyPayoutSql(sql.ref("p.payout_id"))})
  OR EXISTS (SELECT 1 FROM card_transfer_items i WHERE i.driver_id = ${driverId} AND i.held AND i.outcome IS NULL AND ${companyPayoutSql(sql.ref("i.payout_id"))})
  ${unpaid ? sql`OR EXISTS (SELECT 1 FROM earnings_entries e WHERE e.driver_id = ${driverId} AND e.payout_id IS NULL GROUP BY e.currency HAVING sum(e.amount_minor - coalesce(e.cash_minor, 0)) > 0)` : sql``})`;

/**
 * One alert per driver and company while the company's money waits with them (a payout above 0 or a held share). It closes
 * by itself when nothing waits any more and opens again when it does; one an admin closed stays closed. The alert of a
 * driver who left (holdLeavingMember) stays as it is until their payout hold is released, also when they join again.
 */
export async function companyStopAlerts(db: Executor, now: Date): Promise<void> {
  // Supervisor NO on #482 (1): the leaving's alert stays open while the pause is on OR money of a company they left still
  // waits (a payout above 0 in a stay, leftCompanyPayoutSql), also after the release; it closes when neither is true.
  const leftAndHeld = sql`(card_alerts.title = ${LEFT_TITLE} AND (EXISTS (SELECT 1 FROM drivers h WHERE h.driver_id = card_alerts.driver_id AND h.payout_hold_at IS NOT NULL)
    OR EXISTS (SELECT 1 FROM payouts lw WHERE lw.driver_id = card_alerts.driver_id AND lw.status IN ('pending', 'pending_approval') AND lw.amount_minor > 0 AND ${leftCompanyPayoutSql(sql.ref("lw.payout_id"))})))`;
  const waiting = sql`
    SELECT ${ALERT} || d.driver_id || ':' || d.fleet_id AS alert_key, d.driver_id, d.zone_ids[1] AS zone_id,
           left('This driver drives for the company ' || coalesce(f.name, '?') || ' and is not its owner, so nothing is sent to the driver. Nothing is lost: the money waits until the company''s payout is built or an admin decides.', 500) AS detail
      FROM drivers d LEFT JOIN fleets f ON f.fleet_id = d.fleet_id
     WHERE ${companyMemberSql(sql.ref("d.driver_id"))} AND ${moneyWaits(sql.ref("d.driver_id"), false)}`;
  await sql`
    INSERT INTO card_alerts (alert_key, zone_id, driver_id, title, detail, created_at)
    SELECT w.alert_key, w.zone_id, w.driver_id, 'A company driver''s payout waits: the money goes to the company', w.detail, ${now} FROM (${waiting}) w
    ON CONFLICT (alert_key) DO UPDATE SET solved_at = NULL, solved_by = NULL, title = excluded.title, detail = excluded.detail, created_at = excluded.created_at
     WHERE card_alerts.solved_by = ${OVER} OR (card_alerts.solved_at IS NULL AND card_alerts.detail IS DISTINCT FROM excluded.detail AND NOT ${leftAndHeld})`.execute(db);
  await sql`
    UPDATE card_alerts SET solved_at = ${now}, solved_by = ${OVER}
     WHERE solved_at IS NULL AND alert_key LIKE ${`${ALERT}%`} AND NOT ${leftAndHeld}
       AND NOT EXISTS (SELECT 1 FROM (${waiting}) w WHERE w.alert_key = card_alerts.alert_key)`.execute(db);
}

/* ---- leaving the company ---- */

const HOLD_REASON_MAX = 300;
/** What the admin does now. A joining time that is not known (old rows) is said, and the text still fits an alert's 500. */
const whatToDo = (joinedAt: Date | null) =>
  (joinedAt ? "" : "The joining time is not known: check the start date yourself. ") +
  "A release sends only the driver's own money; the company's keeps waiting. A payout with both waits as a whole. To pay the company: Create payout (company time only), pay outside, Mark as paid with a reason; the driver is not told."

/**
 * A driver leaves a company that is not theirs (or is removed), in that transaction, driver row locked, BEFORE fleet_id
 * changes. Money earned there is the company's (owner 2026-10-29): when some waits, also this week's that is in no payout
 * yet, their payouts are paused with the admin's own payout hold and the alert stays open; an admin decides and releases.
 * The audit line keeps when they joined, before the leaving clears it (leftCompaniesOf reads it).
 * A hold that is already set keeps its reason, who and when; the company's reason is added after it.
 */
export async function holdLeavingMember(trx: Trx, driverId: string, now: Date): Promise<void> {
  if (!(await isCompanyMember(trx, driverId))) return;
  const waits = await sql<{ waits: boolean }>`SELECT ${moneyWaits(sql`${driverId}`, true)} AS waits`.execute(trx);
  if (!waits.rows[0]!.waits) return;
  const driver = await trx.selectFrom("drivers as d").innerJoin("fleets as f", "f.fleet_id", "d.fleet_id").select(["d.fleet_id", "d.zone_ids", "d.payout_hold_at", "d.payout_hold_reason", "d.fleet_linked_at", "f.name"]).where("d.driver_id", "=", driverId).executeTakeFirstOrThrow();
  const left = `left company ${driver.name.slice(0, 200)} with money earned there`;
  const both = `${driver.payout_hold_reason ?? ""} · ${left}`;
  // No room for both: the older reason stays whole, the alert below still names the company.
  if (driver.payout_hold_at === null) await trx.updateTable("drivers").set({ payout_hold_at: now, payout_hold_reason: left, payout_hold_by: "system" }).where("driver_id", "=", driverId).execute();
  else if (both.length <= HOLD_REASON_MAX) await trx.updateTable("drivers").set({ payout_hold_reason: both }).where("driver_id", "=", driverId).execute();
  const zoneId = driver.zone_ids[0] ?? null;
  await audit(trx, { adminId: null, action: "payout.hold", targetType: "driver", targetId: driverId, zoneId, detail: { reason: left, fleetId: driver.fleet_id, joinedAt: driver.fleet_linked_at?.toISOString() ?? null, alreadyHeld: driver.payout_hold_at !== null }, at: now });
  const alert = {
    zone_id: zoneId,
    title: LEFT_TITLE,
    detail: `The driver left the company ${driver.name.slice(0, 120)}. Its money waits. ${whatToDo(driver.fleet_linked_at)}`,
    created_at: now,
    solved_at: null,
    solved_by: null,
  };
  await trx.insertInto("card_alerts").values({ alert_key: `${ALERT}${driverId}:${driver.fleet_id}`, driver_id: driverId, trip_id: null, ...alert }).onConflict((oc) => oc.column("alert_key").doUpdateSet(alert)).execute();
}

/** One stay in a company a paused driver left with money there: joined (null: not known) and left. */
export type LeftCompany = { fleetId: string; name: string | null; joinedAt: Date | null; at: Date };

/**
 * The stays in companies a paused driver left with money there during this pause (not older than it), the oldest leaving
 * first; none: the pause is an admin's own, or there is none. Read from the audit line of each leaving (holdLeavingMember),
 * not from the alert: a driver who leaves the same company twice has one alert but two stays.
 */
export async function leftCompaniesOf(ex: Executor, driverId: string): Promise<LeftCompany[]> {
  const { rows } = await sql<{ fleet_id: string; name: string | null; joined_at: string | null; at: Date }>`
    SELECT a.detail->>'fleetId' AS fleet_id, f.name, a.detail->>'joinedAt' AS joined_at, a.at FROM drivers d
      JOIN admin_audit a ON a.at >= d.payout_hold_at AND a.action = 'payout.hold' AND a.target_type = 'driver' AND a.target_id = d.driver_id AND a.admin_id IS NULL AND a.detail->>'fleetId' IS NOT NULL
      LEFT JOIN fleets f ON f.fleet_id = a.detail->>'fleetId'
     WHERE d.driver_id = ${driverId} ORDER BY a.at`.execute(ex);
  return rows.map((r) => ({ fleetId: r.fleet_id, name: r.name, joinedAt: r.joined_at === null ? null : new Date(r.joined_at), at: new Date(r.at) }));
}

/**
 * Fable 1 (2026-12-22): a payout made by hand for such a driver covers one stay in one company, from the joining (when it
 * is known) to the leaving, so the company's money and the driver's own are never in one payout. Two stays: the first one
 * left after `from`. Any other driver: as typed.
 */
export async function insideCompany(ex: Executor, driverId: string, from: Date, to: Date): Promise<{ from: Date; to: Date }> {
  const left = await leftCompaniesOf(ex, driverId);
  if (left.length === 0) return { from, to };
  const stay = left.find((c) => c.at > from);
  const start = stay?.joinedAt && stay.joinedAt > from ? stay.joinedAt : from;
  if (!stay || start >= to) throw new ApiError("conflict", "Nothing in this range was earned in the company: it is the driver's own and is paid after the pause is released.", { reason: "nothing_for_company" });
  return { from: start, to: to > stay.at ? stay.at : to };
}

/** The company this payout of a paused driver belongs to; 409 when its period is not inside one stay; null: no company was left. */
export async function companyOfPayout(ex: Executor, payout: { driver_id: string; period_start: Date; period_end: Date }): Promise<LeftCompany | null> {
  // Supervisor NO on #482 (2): every stay the driver left counts, also after the pause was released (leftStaysOf), so the
  // company can still be marked paid outside: reason required, the company in the audit, no notice to the driver.
  const stays = await leftStaysOf(ex, payout.driver_id);
  const overlaps = stays.filter((c) => payout.period_start < c.at && (!c.joinedAt || payout.period_end > c.joinedAt));
  const inside = overlaps.find((c) => payout.period_end <= c.at && (!c.joinedAt || payout.period_start >= c.joinedAt));
  if (inside) return inside;
  const ownOnly = overlaps.length === 0;
  // Entirely the driver's own: as before while the pause of a leaving is on (it waits with it), a normal payout after.
  if (ownOnly && (await leftCompaniesOf(ex, payout.driver_id)).length === 0) return null;
  throw new ApiError("conflict", "This payout also holds money the driver earned outside the company, before joining or after leaving: it is the driver's own, so it is not closed as paid to the company.", { reason: "holds_own_money" });
}

/** Every company the driver left with money there (the leaving's audit lines), whatever the pause is now. */
export async function leftStaysOf(ex: Executor, driverId: string): Promise<LeftCompany[]> {
  const { rows } = await sql<{ fleet_id: string; name: string | null; joined_at: string | null; at: Date }>`
    SELECT a.detail->>'fleetId' AS fleet_id, f.name, a.detail->>'joinedAt' AS joined_at, a.at FROM admin_audit a
      LEFT JOIN fleets f ON f.fleet_id = a.detail->>'fleetId'
     WHERE a.action = 'payout.hold' AND a.target_type = 'driver' AND a.target_id = ${driverId} AND a.admin_id IS NULL AND a.detail->>'fleetId' IS NOT NULL ORDER BY a.at`.execute(ex);
  return rows.map((r) => ({ fleetId: r.fleet_id, name: r.name, joinedAt: r.joined_at === null ? null : new Date(r.joined_at), at: new Date(r.at) }));
}

/** DriverPayoutAccount.payoutPause: why the driver's payouts are paused; nothing when they are not. Never the admin's own words. */
export async function payoutPauseView(ex: Executor, driverId: string): Promise<{ payoutPause?: { reason: "left_company" | "admin" } }> {
  const held = await ex.selectFrom("drivers").select("driver_id").where("driver_id", "=", driverId).where("payout_hold_at", "is not", null).executeTakeFirst();
  return held ? { payoutPause: { reason: (await leftCompaniesOf(ex, driverId)).length > 0 ? "left_company" : "admin" } } : {};
}

/**
 * Before "Mark as paid" for the company (admin/payouts.ts), with no transaction open: a claim of this payout whose answer
 * never came is looked up at Stripe once. The card job does not do it for a paused driver, so the claim would wait for ever.
 * No answer: it stays as it is and the payout is refused as before.
 */
export async function askBeforeCompanyPaid(db: Db, card: StripeCardApi | null, payoutId: string, now: Date): Promise<void> {
  const row = await db.selectFrom("payouts").select(["driver_id", "status"]).where("payout_id", "=", payoutId).executeTakeFirst();
  if (!card || row?.status !== "pending" || (await leftCompaniesOf(db, row.driver_id)).length === 0) return;
  await sentBefore(db, card, `card_payout:${payoutId}`, now).catch(() => null);
}
