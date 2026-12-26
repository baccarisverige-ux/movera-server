import type { FastifyInstance, FastifyRequest } from "fastify";
import { sql } from "kysely";
import { z } from "zod";
import { adminCoversZone, authenticateAdmin, type Principal } from "../auth/guard.js";
import type { Db, Executor } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { runIdempotent } from "../http/idempotency.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { endPayNowCheck } from "../payments/cardDebtPay.js";
import { liveClaim, retrySettingsOfZone, stoppedCards } from "../payments/cardDebtRetry.js";
import { cardDebtsOf, creditPaysCardDebt } from "../payments/cardDebtWallet.js";
import { UNDER_MINIMUM_BY } from "../payments/cardDebtSmall.js";
import { WRITTEN_OFF_BY } from "../payments/cardDebtWriteOff.js";
import { plannedOp } from "../payments/cardOps.js";
import { cardFlows } from "../payments/rideCard.js";
import { audit } from "./audit.js";
import "../payments/cardSchema.js";

/**
 * v0.18.228 (contract.json#debtWallet.admin / disputed / settings; P3 step 6). The admin side of the card debt:
 *   - GET /admin/payments/card: each debt also carries its tries (CardDebtTry[]), maxTries, stopReason, disputedReason
 *     and the rider's shown balance; negativeBalances lists the riders whose shown balance is below 0 (within the
 *     admin's zones, lowest first, 200 rows). Additive only: an older admin build reads what it read before.
 *     v0.18.234 (erasedRider.writtenOffSums): writtenOff, what Movera wrote off per currency and reason, over all debts.
 *   - POST /admin/payments/card-debts/{tripId}/dispute { disputed, reason }: finance.edit, the trip's zone, audited.
 *   - cardDebtRetryProblem: RiderAppConfig.cardDebtRetry checked when rider_app_config is saved / published.
 */
const LIMIT = 200;
const COUNTED = ["open", "next_payment"] as const;
const money = (amountMinor: number | string, currency: string) => ({ amountMinor: Number(amountMinor), currency });
const inZones = (who: Principal, column: string) => (who.zones.includes("*") ? sql<boolean>`true` : sql<boolean>`${sql.ref(column)} = any(${who.zones})`);

type Overview = { debts: Array<{ tripId: string; riderId: string; amount: { amountMinor: number; currency: string } } & Record<string, unknown>> } & Record<string, unknown>;

/** Adds the v0.18.228 card debt fields to the card money overview (cardAdmin.ts cardMoneyOverview). */
export async function withCardDebtAdmin<O extends Overview>(ex: Executor, who: Principal, overview: O): Promise<O & { negativeBalances: unknown[]; writtenOff?: unknown[] }> {
  const tripIds = overview.debts.map((d) => d.tripId);
  const rows = tripIds.length === 0 ? [] : await ex.selectFrom("rider_card_debts as d").innerJoin("trips as t", "t.trip_id", "d.trip_id").select(["d.debt_id", "d.trip_id", "d.rider_id", "d.currency", "d.stop_reason", "d.disputed_reason", "t.zone_id"]).where("d.trip_id", "in", tripIds).execute();
  const debtIds = rows.map((r) => r.debt_id);
  const tries = debtIds.length === 0 ? [] : await ex.selectFrom("rider_card_debt_tries as r").leftJoin("rider_cards as c", "c.payment_method_id", "r.payment_method_id").select(["r.debt_id", "r.n", "r.kind", "r.result", "r.decline_code", "r.advice_code", "r.at", "c.last4"]).where("r.debt_id", "in", debtIds).orderBy("r.n").execute();
  const maxByZone = new Map<string, number>();
  const maxTries = async (zone: string | null) => {
    const key = zone ?? "";
    if (!maxByZone.has(key)) maxByZone.set(key, (await retrySettingsOfZone(ex, zone)).maxTries);
    return maxByZone.get(key)!;
  };
  const shown = await shownBalances(ex, [...new Set(rows.map((r) => r.rider_id))]);
  const byTrip = new Map(rows.map((r) => [r.trip_id, r]));
  const debts = [];
  for (const d of overview.debts) {
    const r = byTrip.get(d.tripId);
    debts.push({
      ...d,
      tries: r ? tries.filter((t) => t.debt_id === r.debt_id).map((t) => ({ n: t.n, kind: t.kind, result: t.result, declineCode: t.decline_code, adviceCode: t.advice_code, paymentMethodLast4: t.last4 ?? null, at: t.at.toISOString() })) : [],
      maxTries: await maxTries(r?.zone_id ?? null),
      stopReason: r?.stop_reason ?? null,
      disputedReason: r?.disputed_reason ?? null,
      shownBalance: money(shown.get(`${d.riderId}:${d.amount.currency}`) ?? 0, d.amount.currency),
    });
  }
  const writtenOff = await writtenOffSums(ex, who);
  return { ...overview, debts, negativeBalances: await negativeBalances(ex, who), ...(writtenOff.length > 0 ? { writtenOff } : {}) };
}

/** Shown balance per rider + currency: the real balance − the open + next_payment card debts (debtWallet.shownBalance). */
async function shownBalances(ex: Executor, riderIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (riderIds.length === 0) return out;
  for (const w of await ex.selectFrom("rider_wallets").select(["rider_id", "currency", "balance_minor"]).where("rider_id", "in", riderIds).execute()) out.set(`${w.rider_id}:${w.currency}`, Number(w.balance_minor));
  for (const d of await ex.selectFrom("rider_card_debts").select(["rider_id", "currency", sql<string>`sum(amount_minor)`.as("s")]).where("rider_id", "in", riderIds).where("status", "in", [...COUNTED]).groupBy(["rider_id", "currency"]).execute()) {
    const k = `${d.rider_id}:${d.currency}`;
    out.set(k, (out.get(k) ?? 0) - Number(d.s));
  }
  return out;
}

/** CardMoneyOverview.negativeBalances: riders whose shown balance is below 0, from the debts in the admin's zones. */
async function negativeBalances(ex: Executor, who: Principal) {
  const rows = await ex
    .selectFrom("rider_card_debts as d")
    .innerJoin("trips as t", "t.trip_id", "d.trip_id")
    .leftJoin("rider_wallets as w", (j) => j.onRef("w.rider_id", "=", "d.rider_id").onRef("w.currency", "=", "d.currency"))
    .select([
      "d.rider_id",
      "d.currency",
      sql<string>`coalesce(max(w.balance_minor), 0)`.as("real"),
      sql<string>`coalesce(sum(d.amount_minor) FILTER (WHERE d.status IN ('open', 'next_payment')), 0)`.as("card"),
      sql<string>`coalesce(sum(d.amount_minor) FILTER (WHERE d.status = 'disputed'), 0)`.as("disputed"),
      sql<Date>`min(d.created_at)`.as("oldest"),
    ])
    .where("d.status", "in", ["open", "next_payment", "disputed"])
    .where(inZones(who, "t.zone_id"))
    .groupBy(["d.rider_id", "d.currency"])
    .having(sql<boolean>`coalesce(max(w.balance_minor), 0) - coalesce(sum(d.amount_minor) FILTER (WHERE d.status IN ('open', 'next_payment')), 0) < 0`)
    .orderBy(sql`coalesce(max(w.balance_minor), 0) - coalesce(sum(d.amount_minor) FILTER (WHERE d.status IN ('open', 'next_payment')), 0)`)
    .limit(LIMIT)
    .execute();
  return rows.map((r) => ({
    riderId: r.rider_id,
    currency: r.currency,
    realBalance: money(r.real, r.currency),
    cardDebt: money(r.card, r.currency),
    disputed: money(r.disputed, r.currency),
    shownBalance: money(Number(r.real) - Number(r.card), r.currency),
    oldestAt: new Date(r.oldest).toISOString(),
  }));
}

/**
 * CardMoneyOverview.writtenOff: count and sum of the debts with status written_off in the admin's zones, per currency and
 * reason, over all of them (no row limit); erased_rider = by WRITTEN_OFF_BY, under_minimum = by UNDER_MINIMUM_BY. A debt written off and paid later has status paid: not counted. Read only.
 */
async function writtenOffSums(ex: Executor, who: Principal) {
  const rows = await ex
    .selectFrom("rider_card_debts as d")
    .innerJoin("trips as t", "t.trip_id", "d.trip_id")
    .select(["d.currency", "d.written_off_by", sql<number>`count(*)::int`.as("n"), sql<string>`sum(d.amount_minor)`.as("sum")])
    .where("d.status", "=", "written_off")
    .where("d.written_off_by", "in", [WRITTEN_OFF_BY, UNDER_MINIMUM_BY])
    .where(inZones(who, "t.zone_id"))
    .groupBy(["d.currency", "d.written_off_by"])
    .orderBy("d.currency")
    .orderBy("d.written_off_by")
    .execute();
  return rows.map((r) => ({ currency: r.currency, reason: r.written_off_by === WRITTEN_OFF_BY ? "erased_rider" : "under_minimum", count: r.n, amount: money(r.sum, r.currency) }));
}

const notFound = () => new ApiError("not_found", "This payment was not found.", { reason: "card_debt_not_found" });
const notOpen = () => new ApiError("conflict", "This amount is already paid.", { reason: "card_debt_not_open" });
const busy = () => new ApiError("conflict", "A payment of this amount is being made right now. Try again in a moment.", { reason: "card_job_running" });

/**
 * debtWallet.disputed: the admin pauses (disputed: true, from open / next_payment) or resumes (disputed: false) a card
 * debt. While disputed: no try of any kind, credit does not pay it; it stays listed. A try running now (a live claim) =
 * 409 card_job_running; a Pay now bank check left open is ended first. Resume: open when tries < maxTries and its card
 * is neither hard- nor authentication-stopped, else next_payment; then Movera credit pays it (it waited). Audited.
 */
export async function disputeCardDebt(db: Db, who: Principal, tripId: string, body: { disputed: boolean; reason: string }, idem: Parameters<typeof runIdempotent>[1], now: Date) {
  const found = await db.selectFrom("rider_card_debts as d").innerJoin("trips as t", "t.trip_id", "d.trip_id").select(["d.debt_id", "d.paid_by", "t.zone_id"]).where("d.trip_id", "=", tripId).executeTakeFirst();
  if (!found || !found.zone_id || !adminCoversZone(who, found.zone_id)) throw notFound();
  // A Pay now bank check open now: ended first (paid, or cancelled and closed: never a try), outside any transaction.
  if (body.disputed && found.paid_by?.startsWith("claim:pay_now:")) {
    const key = found.paid_by.split(":").slice(3).join(":");
    const op = await plannedOp(db, key);
    const card = cardFlows();
    if (op && op.status === "pending" && op.stripeId && card) {
      if ((await endPayNowCheck(db, card, { op_key: key, ref_id: found.debt_id, stripe_id: op.stripeId }, now)) === "open") throw busy();
    }
  }
  const res = await runIdempotent(db, idem, async (trx) => {
    const d = await trx.selectFrom("rider_card_debts as d").innerJoin("trips as t", "t.trip_id", "d.trip_id").select(["d.debt_id", "d.rider_id", "d.currency", "d.status", "d.paid_by", "d.payment_method_id", "d.retries", "t.zone_id"]).where("d.debt_id", "=", found.debt_id).forUpdate("d").executeTakeFirstOrThrow();
    // v0.18.230 (debtWallet.erasedRider.afterWriteOff): written_off is final; no dispute on or off (409 card_debt_not_open).
    if (d.status === "paid" || d.status === "waived" || d.status === "written_off") throw notOpen();
    const before = d.status;
    let after: "open" | "next_payment" | "disputed" = d.status;
    if (body.disputed) {
      if (d.status !== "disputed") {
        if (liveClaim(d.paid_by, now)) throw busy();
        after = "disputed";
        await trx.updateTable("rider_card_debts").set({ status: "disputed", disputed_reason: body.reason, disputed_at: now, disputed_by: who.subjectId, paid_by: null }).where("debt_id", "=", d.debt_id).execute();
      }
    } else if (d.status === "disputed") {
      const rows = await trx.selectFrom("rider_card_debt_tries").select(["payment_method_id", "off_session", "result", "decline_code", "advice_code", "at"]).where("debt_id", "=", d.debt_id).execute();
      const stopped = stoppedCards(rows);
      const settings = await retrySettingsOfZone(trx, d.zone_id ?? null);
      const pm = d.payment_method_id ?? "";
      after = d.retries + rows.length < settings.maxTries && !stopped.hard.includes(pm) && !stopped.offSession.includes(pm) ? "open" : "next_payment";
      await trx.updateTable("rider_card_debts").set({ status: after, disputed_reason: null, disputed_at: null, disputed_by: null }).where("debt_id", "=", d.debt_id).execute();
      // The credit waited while the debt was disputed (debtWallet.creditPaysDebt).
      await creditPaysCardDebt(trx, d.rider_id, d.currency, now);
    }
    await audit(trx, { adminId: who.subjectId, action: "card_debt.dispute", targetType: "trip", targetId: tripId, zoneId: d.zone_id, detail: { debtId: d.debt_id, disputed: body.disputed, reason: body.reason, before, after }, at: now });
    return { status: 200, body: (await cardDebtsOf(trx, d.rider_id, now, undefined, { debtId: d.debt_id }))[0]! };
  });
  return res.body;
}

/** POST /admin/payments/card-debts/{tripId}/dispute (registered by cardAdmin.ts cardAdminRoutes). */
export async function cardDebtAdminRoutes(app: FastifyInstance, deps: { db: Db; jwtSecret: string; clock?: () => Date }) {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const keyOf = (request: FastifyRequest) => {
    const value = request.headers["idempotency-key"];
    return Array.isArray(value) ? value[0] : value;
  };
  app.post(`${API_PREFIX}/admin/payments/card-debts/:tripId/dispute`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.edit");
    const { tripId } = parseBody(z.object({ tripId: z.string().min(1).max(64) }), request.params);
    // Another zone's trip (or one without a card debt) is 404 before the body is read: nothing leaks.
    const zone = (await deps.db.selectFrom("rider_card_debts as d").innerJoin("trips as t", "t.trip_id", "d.trip_id").select("t.zone_id").where("d.trip_id", "=", tripId).executeTakeFirst())?.zone_id;
    if (!zone || !adminCoversZone(who, zone)) throw notFound();
    const body = parseBody(z.object({ disputed: z.boolean(), reason: z.string().trim().min(3).max(500) }), request.body);
    return disputeCardDebt(deps.db, who, tripId, body, { actor: "admin", subjectId: who.subjectId, key: keyOf(request), method: request.method, route: request.url.split("?")[0]!, body: request.body ?? null }, now());
  });
}

/**
 * debtWallet.settings: RiderAppConfig.cardDebtRetry { enabled boolean, triesPerDay integer 1-3, maxTries integer 1-8 }
 * (missing = the defaults; a missing key inside = its default). DriverAppConfig has no such field. Null = valid.
 */
export function cardDebtRetryProblem(doc: string, document: unknown): string | null {
  const raw = (document as { cardDebtRetry?: unknown } | null | undefined)?.cardDebtRetry;
  if (raw === undefined) return null;
  if (doc === "driver_app_config") return "cardDebtRetry is a rider_app_config setting only";
  if (doc !== "rider_app_config") return null;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "cardDebtRetry must be an object";
  const r = raw as Record<string, unknown>;
  const extra = Object.keys(r).filter((k) => !["enabled", "triesPerDay", "maxTries"].includes(k));
  if (extra.length > 0) return `cardDebtRetry has unknown keys: ${extra.join(", ")}`;
  const int = (v: unknown, min: number, max: number) => v === undefined || (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max);
  if (r["enabled"] !== undefined && typeof r["enabled"] !== "boolean") return "cardDebtRetry.enabled must be true or false";
  if (!int(r["triesPerDay"], 1, 3)) return "cardDebtRetry.triesPerDay must be a whole number from 1 to 3";
  if (!int(r["maxTries"], 1, 8)) return "cardDebtRetry.maxTries must be a whole number from 1 to 8";
  return null;
}
