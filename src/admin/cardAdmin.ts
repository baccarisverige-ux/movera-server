import type { FastifyInstance } from "fastify";
import { cardNeverPaid, noHoldFrom, paidEnd } from "../payments/cardPays.js";
import { isCardMethod } from "../payments/cardZone.js";
import { sql } from "kysely";
import { z } from "zod";
import { authenticateAdmin, adminCoversZone, type Principal } from "../auth/guard.js";
import type { Db, Executor } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { nextDailyTries } from "../payments/cardDebtRetry.js";
import { cardRefundState } from "../payments/cardRefund.js";
import { audit } from "./audit.js";
import { cardDebtAdminRoutes, withCardDebtAdmin } from "./cardDebtAdmin.js";
import "../payments/cardSchema.js";

/**
 * Fable 2 M8 (Rule 0: what the server does with money, the admin sees; contract.json#cardPayments.adminViews):
 *   - GET /admin/payments/card: card debts, disputes, held driver shares, Connect transfers, drivers' Connect accounts
 *     and the open card alerts (newest 200 each), within the admin's zones;
 *   - POST /admin/payments/card-alerts/{alertKey}/close: the admin closes a card alert (who and when are kept, audited);
 *   - cardPaymentOf: the card state of one trip (admin trip read and admin receipt).
 */
const LIMIT = 200;
const money = (amountMinor: number | string, currency: string) => ({ amountMinor: Number(amountMinor), currency });
const at = (d: Date | null) => (d ? d.toISOString() : null);

/** The admin's zones as a SQL filter on a zone column (every zone = no filter). */
const inZones = (who: Principal, column: string) => (who.zones.includes("*") ? sql<boolean>`true` : sql<boolean>`${sql.ref(column)} = any(${who.zones})`);

export async function cardMoneyOverview(ex: Executor, who: Principal, now: Date) {
  const debts = await ex
    .selectFrom("rider_card_debts as d")
    .innerJoin("trips as t", "t.trip_id", "d.trip_id")
    .select(["d.debt_id", "d.payment_method_id", "d.last_try_at", "d.paid_by", "t.zone_id", "d.trip_id", "d.rider_id", "d.currency", "d.amount_minor", "d.status", "d.retries", "d.created_at", "d.paid_at", "d.written_off_at", "d.written_off_by"])
    .where(inZones(who, "t.zone_id"))
    .orderBy("d.created_at", "desc")
    .limit(LIMIT)
    .execute();
  const disputes = await ex
    .selectFrom("card_disputes as d")
    .leftJoin("trips as t", "t.trip_id", "d.trip_id")
    .leftJoin("card_dispute_adjustments as a", "a.dispute_id", "d.dispute_id")
    .select(["d.dispute_id", "d.trip_id", "d.currency", "d.amount_minor", "d.reason", "d.status", "d.created_at", "d.closed_at", "d.clawed_back_minor", "t.zone_id"])
    .where(inZones(who, "t.zone_id"))
    .orderBy("d.created_at", "desc")
    .limit(LIMIT)
    .execute();
  const held = await ex
    .selectFrom("card_transfer_items as i")
    .innerJoin("payouts as p", "p.payout_id", "i.payout_id")
    .select(["i.payout_id", "i.trip_id", "i.driver_id", "i.currency", "i.amount_minor", "i.forfeited_minor", "i.hold_reason", "i.outcome", "i.released_at", "i.created_at"])
    .where("i.held", "=", true)
    .where(inZones(who, "p.zone_id"))
    .orderBy("i.created_at", "desc")
    .limit(LIMIT)
    .execute();
  const transfers = await ex
    .selectFrom("card_transfers as c")
    .innerJoin("payouts as p", "p.payout_id", "c.payout_id")
    .select(["c.payout_id", "c.driver_id", "c.transfer_id", "c.currency", "c.amount_minor", "c.reversed_minor", "c.created_at"])
    .where(inZones(who, "p.zone_id"))
    .orderBy("c.created_at", "desc")
    .limit(LIMIT)
    .execute();
  const accounts = await ex
    .selectFrom("driver_payout_accounts as a")
    .innerJoin("drivers as d", "d.driver_id", "a.driver_id")
    .select(["a.driver_id", "d.first_name", "a.status", "a.created_at", "a.updated_at"])
    .where(who.zones.includes("*") ? sql<boolean>`true` : sql<boolean>`d.zone_ids && ${who.zones}::text[]`)
    .orderBy("a.updated_at", "desc")
    .limit(LIMIT)
    .execute();
  const alerts = await ex
    .selectFrom("card_alerts")
    .select(["alert_key", "zone_id", "trip_id", "driver_id", "title", "detail", "created_at"])
    .where("solved_at", "is", null)
    .where(who.zones.includes("*") ? sql<boolean>`true` : sql<boolean>`(zone_id is null or zone_id = any(${who.zones}))`)
    .orderBy("created_at", "desc")
    .limit(LIMIT)
    .execute();
  const next = await nextDailyTries(ex, debts, now);
  return {
    debts: debts.map((d) => ({ tripId: d.trip_id, riderId: d.rider_id, amount: money(d.amount_minor, d.currency), status: d.status, retries: d.retries, nextRetryAt: at(next.get(d.debt_id) ?? null), createdAt: d.created_at.toISOString(), paidAt: at(d.paid_at), ...writtenOffView(d) })),
    disputes: disputes.map((d) => ({ disputeId: d.dispute_id, tripId: d.trip_id, amount: money(d.amount_minor, d.currency), reason: d.reason, status: d.status, createdAt: d.created_at.toISOString(), closedAt: at(d.closed_at), driverShareTaken: money(d.clawed_back_minor, d.currency) })),
    heldShares: held.map((h) => ({ payoutId: h.payout_id, tripId: h.trip_id, driverId: h.driver_id, amount: money(h.amount_minor, h.currency), kept: money(h.forfeited_minor, h.currency), reason: h.hold_reason, outcome: h.outcome, releasedAt: at(h.released_at), createdAt: h.created_at.toISOString() })),
    transfers: transfers.map((t) => ({ payoutId: t.payout_id, driverId: t.driver_id, transferId: t.transfer_id, amount: money(t.amount_minor, t.currency), reversed: money(t.reversed_minor, t.currency), createdAt: t.created_at.toISOString() })),
    accounts: accounts.map((a) => ({ driverId: a.driver_id, firstName: a.first_name, status: a.status, createdAt: a.created_at.toISOString(), updatedAt: a.updated_at.toISOString() })),
    alerts: alerts.map(alertView),
  };
}

/** v0.18.230 (debtWallet.erasedRider.adminView): writtenOffAt / writtenOffBy on a written_off row; null for every other status. */
const writtenOffView = (d: { status: string; written_off_at: Date | null; written_off_by: string | null }) =>
  d.status === "written_off" ? { writtenOffAt: at(d.written_off_at), writtenOffBy: d.written_off_by } : { writtenOffAt: null, writtenOffBy: null };

const alertView = (a: { alert_key: string; zone_id: string | null; trip_id: string | null; driver_id: string | null; title: string; detail: string | null; created_at: Date; solved_at?: Date | null }) => ({
  alertKey: a.alert_key,
  zoneId: a.zone_id,
  tripId: a.trip_id,
  driverId: a.driver_id,
  title: a.title,
  detail: a.detail,
  createdAt: a.created_at.toISOString(),
  closedAt: at(a.solved_at ?? null),
});

/** The admin closes a card alert (kept with who and when; audited). Another zone's alert = 403. */
export async function closeCardAlert(db: Db, who: Principal, alertKey: string, note: string | null, now: Date) {
  return db.transaction().execute(async (trx) => {
    const row = await trx.selectFrom("card_alerts").selectAll().where("alert_key", "=", alertKey).forUpdate().executeTakeFirst();
    if (!row) throw new ApiError("not_found", "No such alert.", { reason: "alert_not_found" });
    if (row.zone_id && !adminCoversZone(who, row.zone_id)) throw new ApiError("forbidden", "This alert is outside your zones.", { reason: "zone_out_of_scope" });
    if (!row.solved_at) {
      await trx.updateTable("card_alerts").set({ solved_at: now, solved_by: who.subjectId }).where("alert_key", "=", alertKey).execute();
      await audit(trx, { adminId: who.subjectId, action: "card_alert.close", targetType: "card_alert", targetId: alertKey, zoneId: row.zone_id, detail: { note }, at: now });
    }
    return alertView((await trx.selectFrom("card_alerts").selectAll().where("alert_key", "=", alertKey).executeTakeFirstOrThrow()));
  });
}

type CardTrip = { trip_id: string; currency: string; status: string; payment_method: string; payment_status: string | null; ended_at: Date | null; payment_intent_id?: string | null; card_state?: string | null; hold_amount_minor?: string | number | null; card_captured_minor?: string | number | null; card_available_on?: Date | null };

/** Every hold on the card: the first one and the extra ones (route changes, a raised price); null = there was none. */
async function holdSumOf(ex: Executor, trip: CardTrip): Promise<number | null> {
  // Still running: also one that is about to be given back. After the end: only the ones that were used.
  const counted = trip.card_state === "held" || !trip.card_state ? (["held", "to_release", "captured"] as const) : (["held", "captured"] as const);
  const extras = await ex.selectFrom("trip_card_holds").select("amount_minor").where("trip_id", "=", trip.trip_id).where("status", "in", [...counted]).execute();
  const main = trip.hold_amount_minor ?? null;
  return main === null && extras.length === 0 ? null : extras.reduce((sum, x) => sum + Number(x.amount_minor), Number(main ?? 0));
}

/**
 * The word for the box. A ride where nothing was held on the card: no_hold (it goes on, waits for its charge, or Movera
 * credit paid all of it) or never_charged (it ended before that charge existed, or too long ago). A debt that is paid is no
 * debt any more. Null = the card has no part in this ride.
 */
async function boxStateOf(ex: Executor, trip: CardTrip, hold: number | null, paidByCard: number, debtPaid: boolean, now: Date): Promise<string | null> {
  if (trip.card_state === "debt") return debtPaid && paidByCard > 0 ? "captured" : "debt";
  if (trip.card_state === "released" && hold === null) return "no_hold";
  if (trip.card_state) return trip.card_state;
  if (!isCardMethod(trip.payment_method)) return null;
  if (trip.ended_at === null) return hold === null ? "no_hold" : "held";
  if (cardNeverPaid(trip as Parameters<typeof cardNeverPaid>[0], now, await noHoldFrom(ex))) return "never_charged";
  return paidEnd(trip as Parameters<typeof paidEnd>[0]) ? (hold === null ? "no_hold" : "held") : null;
}

/** The card state of one trip (admin trip read, admin receipt). Null when the card has no part in it. */
export async function cardPaymentOf(ex: Executor, trip: CardTrip, now: Date) {
  const debt = await ex.selectFrom("rider_card_debts").select(["amount_minor", "status", "paid_by"]).where("trip_id", "=", trip.trip_id).executeTakeFirst();
  const hold = await holdSumOf(ex, trip);
  // A debt the card paid later is the card's money too; one that Movera credit paid is not.
  const later = debt?.status === "paid" && debt.paid_by !== "credit" ? Number(debt.amount_minor) : 0;
  const captured = trip.card_captured_minor === null || trip.card_captured_minor === undefined ? (later > 0 ? later : null) : Number(trip.card_captured_minor) + later;
  const state = await boxStateOf(ex, trip, hold, captured ?? 0, debt?.status === "paid", now);
  if (state === null) return null;
  const refunds = await cardRefundState(ex, trip.trip_id);
  const open = await ex.selectFrom("card_disputes").select((eb) => eb.fn.countAll<string>().as("n")).where("trip_id", "=", trip.trip_id).where("closed_at", "is", null).executeTakeFirstOrThrow();
  const c = trip.currency;
  return {
    state,
    hold: hold === null ? null : money(hold, c),
    captured: captured === null ? null : money(captured, c),
    availableOn: at(trip.card_available_on ?? null),
    refundQueued: money(refunds.queuedMinor, c),
    refundSent: money(refunds.sentMinor, c),
    refundRefused: money(refunds.refusedMinor, c),
    debt: debt ? { amount: money(debt.amount_minor, c), status: debt.status } : null,
    openDisputes: Number(open.n),
  };
}

export async function cardAdminRoutes(app: FastifyInstance, deps: { db: Db; jwtSecret: string; clock?: () => Date }) {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  app.get(`${API_PREFIX}/admin/payments/card`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.read");
    return withCardDebtAdmin(deps.db, who, await cardMoneyOverview(deps.db, who, now())); // v0.18.228 debtWallet.admin
  });
  app.post(`${API_PREFIX}/admin/payments/card-alerts/:alertKey/close`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.edit");
    const { alertKey } = parseBody(z.object({ alertKey: z.string().min(1).max(300) }), request.params);
    const body = parseBody(z.object({ note: z.string().trim().max(1000).optional() }), request.body ?? {});
    return closeCardAlert(deps.db, who, alertKey, body.note ?? null, now());
  });
  await cardDebtAdminRoutes(app, deps); // v0.18.228 debtWallet.disputed: POST /admin/payments/card-debts/{tripId}/dispute
}
