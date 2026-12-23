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
// L-COMPANY-PAY release 1 (0230): a split payout says whose money it is: the company's (payee_fleet_id) always waits,
// sending to a company is off (no switch yet), also after the driver left; the driver's own goes as any other, also
// while they are a member (the week of joining is cut at that moment). A payout from before the split: today's rule.
// Release 1b, supervisor point 5 (advice): a member who became the owner of that company: its money stamped while he was a
// member is now his own as its owner, and is sent as his own (never a company payout that waits for good).
const ownsPayee = (fleet: string, driver: string) =>
  sql<boolean>`EXISTS (SELECT 1 FROM fleets fo WHERE fo.fleet_id = ${sql.ref(fleet)} AND fo.owner_driver_id = ${sql.ref(driver)})`;
/** SQL: the payout alias `p` is a company's split payout that waits (not the driver's own company). */
const companySplitSql = (p: string) => sql<boolean>`(${sql.ref(`${p}.payee_split`)} AND ${sql.ref(`${p}.payee_fleet_id`)} IS NOT NULL AND NOT ${ownsPayee(`${p}.payee_fleet_id`, `${p}.driver_id`)})`;

export const companyPayoutSql = (payoutId: RawBuilder<unknown>) =>
  sql<boolean>`EXISTS (SELECT 1 FROM payouts cp JOIN drivers cj ON cj.driver_id = cp.driver_id WHERE cp.payout_id = ${payoutId} AND (
    ${companySplitSql("cp")}
    OR (NOT cp.payee_split AND (cp.period_end <= cj.fleet_linked_at) IS NOT TRUE AND ${companyMemberSql(sql.ref("cp.driver_id"))})))`;

/**
 * L-COMPANY-RELEASE-ALL (Fable L 2026-12-23): SQL: the payout `payoutId` covers time of a stay in a company the driver left
 * (the leaving's audit line, holdLeavingMember: from the joining, unknown = always, to the leaving). Such money stays the
 * company's: never sent to the driver, also after an admin releases the pause; an admin may close it as paid outside to
 * the company (Mark as paid). The driver's own money (outside every stay) goes after the release.
 */
/** The leavings of a company with money there (holdLeavingMember's audit lines), for the driver `driverId`. */
const leavingsOf = (driverId: RawBuilder<unknown>) =>
  sql`SELECT la.at, (la.detail->>'joinedAt')::timestamptz AS joined_at FROM admin_audit la
       WHERE la.action = 'payout.hold' AND la.target_type = 'driver' AND la.target_id = ${driverId} AND la.admin_id IS NULL AND la.detail->>'fleetId' IS NOT NULL`;

/** SQL: the earnings entry `e` was earned inside a stay the driver left (from the joining, unknown = always, to the leaving). */
export const inLeftStaySql = (e: string) =>
  sql<boolean>`EXISTS (SELECT 1 FROM (${leavingsOf(sql.ref(`${e}.driver_id`))}) s WHERE ${sql.ref(`${e}.at`)} < s.at AND (s.joined_at IS NULL OR ${sql.ref(`${e}.at`)} >= s.joined_at))`;

/**
 * L-COMPANY-RELEASE-ALL, decided by the payout's OWN earnings entries (second supervisor NO on #482), never by its dates:
 * SQL: the payout `payoutId` holds money of a stay the driver left: never sent to the driver, also after the release
 * (all of it the company's: an admin may close it as paid outside to the company; mixed: it waits as a whole). One wholly
 * the driver's own goes. A payout with no entries (made by hand before entries were linked) keeps the date rule.
 */
export const leftCompanyPayoutSql = (payoutId: RawBuilder<unknown>) =>
  sql<boolean>`EXISTS (SELECT 1 FROM payouts lp WHERE lp.payout_id = ${payoutId} AND (
    -- Supervisor NO on #486 (4): a split payout (0230) says whose money it is: only its payee decides.
    ${companySplitSql("lp")} OR (NOT lp.payee_split AND (
    EXISTS (SELECT 1 FROM earnings_entries le WHERE le.payout_id = lp.payout_id AND ${inLeftStaySql("le")})
    OR (NOT EXISTS (SELECT 1 FROM earnings_entries lx WHERE lx.payout_id = lp.payout_id)
        AND EXISTS (SELECT 1 FROM (${leavingsOf(sql.ref("lp.driver_id"))}) s WHERE lp.period_start < s.at AND (s.joined_at IS NULL OR lp.period_end > s.joined_at)))))))`;

/** SQL: money of a stay the driver `driverId` left still waits: a payout above 0, a held share, or earnings in no payout yet. */
export const leftStayMoneySql = (driverId: RawBuilder<unknown>) => sql<boolean>`(
  EXISTS (SELECT 1 FROM payouts lw WHERE lw.driver_id = ${driverId} AND lw.status IN ('pending', 'pending_approval') AND lw.amount_minor > 0 AND ${leftCompanyPayoutSql(sql.ref("lw.payout_id"))})
  OR EXISTS (SELECT 1 FROM card_transfer_items li WHERE li.driver_id = ${driverId} AND li.held AND li.outcome IS NULL AND ${leftCompanyPayoutSql(sql.ref("li.payout_id"))})
  OR EXISTS (SELECT 1 FROM earnings_entries lu WHERE lu.driver_id = ${driverId} AND lu.payout_id IS NULL AND ${inLeftStaySql("lu")} GROUP BY lu.currency HAVING sum(lu.amount_minor - coalesce(lu.cash_minor, 0)) > 0))`;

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

/**
 * Release 1b, supervisor point 5: SQL rows (driver_id, fleet_id) for every company whose stamped money waits with the
 * driver: a split payout of it above 0, a held share of one, or stamped unpaid entries whose company part (amount less
 * the cash in his hand and his own share) is above 0. Counted on its own, never netted with his own debt; never his own
 * company (ownsPayee). Holds for a member and for a driver who left alike.
 */
const companyMoneyRows = (driverId: RawBuilder<unknown> | null) => sql<{ driver_id: string; fleet_id: string }>`
  SELECT cw.driver_id, cw.payee_fleet_id AS fleet_id FROM payouts cw
   WHERE cw.status IN ('pending', 'pending_approval') AND cw.amount_minor > 0 AND ${companySplitSql("cw")} ${driverId ? sql`AND cw.driver_id = ${driverId}` : sql``}
  UNION
  SELECT ch.driver_id, chp.payee_fleet_id FROM card_transfer_items ch JOIN payouts chp ON chp.payout_id = ch.payout_id
   WHERE ch.held AND ch.outcome IS NULL AND ${companySplitSql("chp")} ${driverId ? sql`AND ch.driver_id = ${driverId}` : sql``}
  UNION
  SELECT cu.driver_id, cu.payee_fleet_id FROM earnings_entries cu
   WHERE cu.payout_id IS NULL AND cu.payee_fleet_id IS NOT NULL AND NOT ${ownsPayee("cu.payee_fleet_id", "cu.driver_id")} ${driverId ? sql`AND cu.driver_id = ${driverId}` : sql``}
   GROUP BY cu.driver_id, cu.payee_fleet_id, cu.currency
  HAVING sum(cu.amount_minor - CASE WHEN cu.kind IN ('trip', 'tip') THEN coalesce(cu.cash_minor, 0) ELSE 0 END - coalesce(cu.own_net_minor, 0)) > 0`;

/** SQL: money of the company waits with this member: a payout above 0, a held share, or (`unpaid`) earnings in no payout yet. */
const moneyWaits = (driverId: RawBuilder<unknown>, unpaid: boolean) => sql<boolean>`(
  EXISTS (SELECT 1 FROM payouts p WHERE p.driver_id = ${driverId} AND p.status IN ('pending', 'pending_approval') AND p.amount_minor > 0 AND ${companyPayoutSql(sql.ref("p.payout_id"))})
  OR EXISTS (SELECT 1 FROM card_transfer_items i WHERE i.driver_id = ${driverId} AND i.held AND i.outcome IS NULL AND ${companyPayoutSql(sql.ref("i.payout_id"))})
  ${unpaid ? sql`OR EXISTS (SELECT 1 FROM earnings_entries e WHERE e.driver_id = ${driverId} AND e.payout_id IS NULL AND NOT e.payee_stamped GROUP BY e.currency HAVING sum(e.amount_minor - coalesce(e.cash_minor, 0)) > 0)` : sql``}
  OR EXISTS (${companyMoneyRows(driverId)}))`;

/**
 * One alert per driver and company while the company's money waits with them (a payout above 0 or a held share). It closes
 * by itself when nothing waits any more and opens again when it does; one an admin closed stays closed. The alert of a
 * driver who left (holdLeavingMember) stays as it is until their payout hold is released, also when they join again.
 */
export async function companyStopAlerts(db: Executor, now: Date): Promise<void> {
  // Supervisor NO on #482 (1): the leaving's alert stays open while the pause is on OR money of a company they left still
  // waits (a payout above 0 in a stay, leftCompanyPayoutSql), also after the release; it closes when neither is true.
  // Second NO on #482: also while earnings of the stay are in no payout yet, or a share of it is held.
  const leftAndHeld = sql`(card_alerts.title = ${LEFT_TITLE} AND (EXISTS (SELECT 1 FROM drivers h WHERE h.driver_id = card_alerts.driver_id AND h.payout_hold_at IS NOT NULL)
    OR ${leftStayMoneySql(sql.ref("card_alerts.driver_id"))}))`;
  // One closed by this job (never one an admin closed) opens again when such money waits again.
  await sql`UPDATE card_alerts SET solved_at = NULL, solved_by = NULL
     WHERE solved_by = ${OVER} AND alert_key LIKE ${`${ALERT}%`} AND ${leftAndHeld}`.execute(db);
  // One row per driver and company (DISTINCT ON): the company's money waiting, or its debt (a split payout below 0).
  const waiting = sql`SELECT DISTINCT ON (alert_key) * FROM (
    SELECT ${ALERT} || d.driver_id || ':' || d.fleet_id AS alert_key, d.driver_id, d.zone_ids[1] AS zone_id,
           left('This driver drives for the company ' || coalesce(f.name, '?') || ' and is not its owner, so nothing is sent to the driver. Nothing is lost: the money waits until the company''s payout is built or an admin decides.', 500) AS detail
      FROM drivers d LEFT JOIN fleets f ON f.fleet_id = d.fleet_id
     WHERE ${companyMemberSql(sql.ref("d.driver_id"))} AND ${moneyWaits(sql.ref("d.driver_id"), false)}
    UNION
    SELECT ${ALERT} || cm.driver_id || ':' || cm.fleet_id, cm.driver_id, d.zone_ids[1],
           left('The company ' || coalesce(f.name, '?') || ' has money waiting with this driver (a payout or earnings of the company). Nothing is sent to the driver; pay the company outside and Mark as paid with a reason.', 500)
      FROM (${companyMoneyRows(null)}) cm JOIN drivers d ON d.driver_id = cm.driver_id LEFT JOIN fleets f ON f.fleet_id = cm.fleet_id
     WHERE NOT (${companyMemberSql(sql.ref("d.driver_id"))} AND d.fleet_id = cm.fleet_id)
    UNION ALL
    -- L NO on e9002b8f (2): a company's split payout below 0 (its refunds or lost disputes) is the company's debt: never
    -- taken from the driver's own (ownMoney.ts), in no owing list of a driver, so it gets its own alert while it waits.
    SELECT ${ALERT} || cd.driver_id || ':' || cd.payee_fleet_id, cd.driver_id, d.zone_ids[1],
           left('The company ' || coalesce(f.name, '?') || ' owes Movera: its payout is below 0. It is never taken from the driver; settle it with the company and Mark as paid with a reason.', 500)
      FROM payouts cd JOIN drivers d ON d.driver_id = cd.driver_id LEFT JOIN fleets f ON f.fleet_id = cd.payee_fleet_id
     WHERE cd.status IN ('pending', 'pending_approval') AND cd.amount_minor < 0 AND ${companySplitSql("cd")}
  ) all_waiting ORDER BY alert_key`;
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
  // L-PAUSE-REASON-LONG (supervisor 2026-12-23): no room for both = the admin's own text is cut (whole characters, "…"),
  // never the company's reason, so the Release dialog still sees the fleet.
  const tail = ` · ${left}`;
  const own = driver.payout_hold_reason ?? "";
  const room = HOLD_REASON_MAX - tail.length;
  const ownChars = Array.from(own);
  const ownFit = own.length <= room ? own : (() => { const out: string[] = []; let n = 0; for (const c of ownChars) { if (n + c.length > room - 1) break; out.push(c); n += c.length; } return `${out.join("")}…`; })();
  const both = `${ownFit}${tail}`;
  if (driver.payout_hold_at === null) await trx.updateTable("drivers").set({ payout_hold_at: now, payout_hold_reason: left, payout_hold_by: "system" }).where("driver_id", "=", driverId).execute();
  else await trx.updateTable("drivers").set({ payout_hold_reason: both }).where("driver_id", "=", driverId).execute();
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
  const paused = (await leftCompaniesOf(ex, driverId)).length > 0;
  // Second NO on #482 (4): after the release too, a range that reaches into a stay is cut to it.
  const left = await leftStaysOf(ex, driverId);
  if (left.length === 0) return { from, to };
  const stay = left.find((c) => c.at > from && (!c.joinedAt || c.joinedAt < to));
  if (!stay) {
    if (!paused) return { from, to };
    throw new ApiError("conflict", "Nothing in this range was earned in the company: it is the driver's own and is paid after the pause is released.", { reason: "nothing_for_company" });
  }
  const start = stay.joinedAt && stay.joinedAt > from ? stay.joinedAt : from;
  return { from: start, to: to > stay.at ? stay.at : to };
}

/** The company this payout of a paused driver belongs to; 409 when its period is not inside one stay; null: no company was left. */
export async function companyOfPayout(ex: Executor, payout: { payout_id?: string; driver_id: string; period_start: Date; period_end: Date }): Promise<LeftCompany | null> {
  // Second NO on #482: decided by the payout's own earnings entries (their time inside a stay), never by its dates. All
  // of one stay: that company (Mark as paid to it, reason required, no notice). All own: a normal payout (null). Both: 409.
  // Supervisor NO on #486 (4): a split payout (0230): only its payee decides, never the entries' time.
  if (payout.payout_id) {
    const p = await ex.selectFrom("payouts").select(["payee_split", "payee_fleet_id"]).where("payout_id", "=", payout.payout_id).executeTakeFirst();
    if (p?.payee_split) return p.payee_fleet_id && !(await ownsCompany(ex, payout.driver_id, p.payee_fleet_id)) ? await splitCompanyOf(ex, p.payee_fleet_id) : null;
  }
  const stays = await leftStaysOf(ex, payout.driver_id);
  if (stays.length === 0) return null;
  const inStay = (at: Date) => stays.find((c) => at < c.at && (!c.joinedAt || at >= c.joinedAt)) ?? null;
  const entries = payout.payout_id ? await ex.selectFrom("earnings_entries").select("at").where("payout_id", "=", payout.payout_id).execute() : [];
  if (entries.length > 0) {
    const found = entries.map((e) => inStay(new Date(e.at)));
    if (found.every((c) => c === null)) return null;
    const first = found[0];
    if (first && found.every((c) => c !== null && c.at.getTime() === first.at.getTime())) return first;
    throw holdsOwnMoney();
  }
  // No entries (a payout made by hand before entries were linked): the dates, as before.
  const overlaps = stays.filter((c) => payout.period_start < c.at && (!c.joinedAt || payout.period_end > c.joinedAt));
  const inside = overlaps.find((c) => payout.period_end <= c.at && (!c.joinedAt || payout.period_start >= c.joinedAt));
  if (inside) return inside;
  if (overlaps.length === 0 && (await leftCompaniesOf(ex, payout.driver_id)).length === 0) return null;
  throw holdsOwnMoney();
}

const holdsOwnMoney = () => new ApiError("conflict", "This payout also holds money the driver earned outside the company, before joining or after leaving: it is the driver's own, so it is not closed as paid to the company.", { reason: "holds_own_money" });

/** Every company the driver left with money there (the leaving's audit lines), whatever the pause is now. */
export async function leftStaysOf(ex: Executor, driverId: string): Promise<LeftCompany[]> {
  const { rows } = await sql<{ fleet_id: string; name: string | null; joined_at: string | null; at: Date }>`
    SELECT a.detail->>'fleetId' AS fleet_id, f.name, a.detail->>'joinedAt' AS joined_at, a.at FROM admin_audit a
      LEFT JOIN fleets f ON f.fleet_id = a.detail->>'fleetId'
     WHERE a.action = 'payout.hold' AND a.target_type = 'driver' AND a.target_id = ${driverId} AND a.admin_id IS NULL AND a.detail->>'fleetId' IS NOT NULL ORDER BY a.at`.execute(ex);
  return rows.map((r) => ({ fleetId: r.fleet_id, name: r.name, joinedAt: r.joined_at === null ? null : new Date(r.joined_at), at: new Date(r.at) }));
}

/** L-COMPANY-PAY release 1: the company a split payout belongs to, for "Mark as paid" to it outside. */
/** Release 1b (point 5): the driver now owns this company (its money stamped while he was a member is his own). */
export async function ownsCompany(ex: Executor, driverId: string, fleetId: string): Promise<boolean> {
  return (await ex.selectFrom("fleets").select("fleet_id").where("fleet_id", "=", fleetId).where("owner_driver_id", "=", driverId).executeTakeFirst()) !== undefined;
}

export async function splitCompanyOf(ex: Executor, fleetId: string): Promise<LeftCompany> {
  const f = await ex.selectFrom("fleets").select("name").where("fleet_id", "=", fleetId).executeTakeFirst();
  return { fleetId, name: f?.name ?? null, joinedAt: null, at: new Date(0) };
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
