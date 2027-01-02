import { sql } from "kysely";
import { contract } from "../contract/contract.js";
import type { Executor, Trx } from "../db/db.js";
import { liveDocument, standardKey } from "../config/service.js";
import { scheduleTimer } from "../jobs/timers.js";
import { WITHDRAW_CASH } from "../dispatch/runtime/shared.js";
import { OPEN_PLUS_OWN, PAID_AFTER_PAYOUT } from "./paidAfterPayout.js";

// Kept exported from here so every old import still works (it lives in a leaf file: L-ADMIN-CLI-CYCLE).
export { OPEN_PLUS_OWN, PAID_AFTER_PAYOUT };

/**
 * S5 J8, contract v0.18.84 `debtModel.driverOwes` (owner Q-S5-1 "Both" 2026-11-12; 2026-11-13 14:22 "150 DT … admin can
 * change", 14:32 shipped OFF, 14:54 "can recive trip but cash trip … always admin can switch on/off", 14:59 "What he
 * owes Movera", 15:01 "He keeps it").
 *
 * owed (per currency) = −min(0, his next payout worked out now + the rest carried from earlier payouts below 0):
 * the cash he holds (commission + rider debt he collected on pay-in-car trips) minus the earnings Movera holds for him,
 * plus what is still owed from earlier weeks. A "Driver paid Movera" entry (paid_to_movera, +amount) raises the sum.
 *
 * The limit (CountryRules.driverOwesLimit of the country standard) only stops NEW pay-in-car offers; going online is
 * never refused, card / Apple Pay / wallet trips still come, and rides he already accepted stay his.
 */

type Money = { amountMinor: number; currency: string };
export type OwesLimit = { enabled: boolean; max: Money | null };

const DEFAULTS = (contract as unknown as { configDefaults: { driverOwesLimit: Record<string, OwesLimit> } }).configDefaults.driverOwesLimit;

/** The contract's own payout sum (admin/payouts.ts payoutLines): every amount, less the cash of trips and cash tips. */
const PAYOUT_SUM = sql<string>`coalesce(sum(e.amount_minor - CASE WHEN e.kind IN ('trip', 'tip') THEN coalesce(e.cash_minor, 0) ELSE 0 END), 0)`;

/**
 * CountryRules.driverOwesLimit of the country standard (a zone's own value is ignored). Missing = the contract default
 * (OFF everywhere; TN 150 DT stored). Usable only when enabled with a max > 0.
 */
export async function owesLimitOf(ex: Executor, country: string | null): Promise<OwesLimit> {
  if (!country) return { enabled: false, max: null };
  const doc = (await liveDocument<{ driverOwesLimit?: Partial<OwesLimit> }>(ex, "country_rules", standardKey(country)))?.document;
  const set = doc?.driverOwesLimit;
  const fallback = DEFAULTS[country] ?? { enabled: false, max: null };
  const own = set && "max" in set ? (set.max ?? null) : fallback.max;
  // A max in another currency (only in a document of before) counts as missing where the country has a default.
  const max = own && fallback.max && own.currency !== fallback.max.currency ? fallback.max : own;
  const enabled = set && typeof set.enabled === "boolean" ? set.enabled : fallback.enabled;
  return { enabled: enabled && max !== null && max.amountMinor > 0, max };
}

/**
 * The signed sum S of each driver in `currency`: his next payout worked out now (unpaid entries, less the cash he
 * holds) plus the rest carried from his open payouts below 0. Below 0 = he owes Movera −S; above 0 = Movera owes him S.
 * One grouped query over the unpaid entries (index earnings_unpaid) and one over the open payouts below 0, for all
 * `driverIds` at once (Rule 33). Carried rest before J13 (contract debtModel.driverOwes.owed, Q-M3 / Q-S5-7a): a payout
 * below 0 that is not paid yet is read as it is (no UPDATE).
 */
export async function netByDriver(ex: Executor, driverIds: readonly string[], currency: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (driverIds.length === 0) return out;
  const ids = [...new Set(driverIds)];
  const unpaid = await ex
    .selectFrom("earnings_entries as e")
    .select(["e.driver_id", PAYOUT_SUM.as("sum")])
    .where("e.driver_id", "in", ids)
    .where("e.payout_id", "is", null)
    .where("e.currency", "=", currency)
    .groupBy("e.driver_id")
    .execute();
  // Must-fix 2 (owner Q-M3 / Q-S5-7: the negative rest carries over): an open payout below 0 counts as owed, less the
  // "Driver paid Movera" entries linked to it after it was made (driversOwing.ts; J8b: not the ones inside its
  // amount); a payout they cover in full is paid and drops out.
  const carried = await ex
    .selectFrom("payouts as p")
    .select(["p.driver_id", sql<string>`coalesce(sum(p.amount_minor + ${PAID_AFTER_PAYOUT}), 0)`.as("sum")])
    .where("p.driver_id", "in", ids)
    .where("p.currency", "=", currency)
    .where("p.amount_minor", "<", "0")
    .where("p.status", "in", ["pending", "pending_approval"])
    .groupBy("p.driver_id")
    .execute();
  // Owner 2026-12-29 (fault 6 "Yes, add them", contract.json#debtModel.driverOwesNetting): his open payouts above 0
  // (his own, not a company's) are set against what he owes, never above it: owed = minus payouts less open plus payouts.
  const plus = await openPlusByDriver(ex, ids, currency);
  for (const id of ids) out.set(id, 0);
  for (const r of unpaid) out.set(r.driver_id, (out.get(r.driver_id) ?? 0) + Number(r.sum));
  for (const r of carried) out.set(r.driver_id, (out.get(r.driver_id) ?? 0) + Number(r.sum));
  for (const [id, open] of plus) {
    const s = out.get(id) ?? 0;
    if (s < 0) out.set(id, s + Math.min(open, -s));
  }
  return out;
}

/** The sum of each driver's open payouts above 0 that are his own money (OPEN_PLUS_OWN), in `currency`. */
export async function openPlusByDriver(ex: Executor, driverIds: readonly string[], currency: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (driverIds.length === 0) return out;
  const rows = await ex.selectFrom("payouts as p").select(["p.driver_id", sql<string>`coalesce(sum(p.amount_minor), 0)`.as("sum")])
    .where("p.driver_id", "in", [...new Set(driverIds)]).where("p.currency", "=", currency).where(OPEN_PLUS_OWN).groupBy("p.driver_id").execute();
  for (const r of rows) out.set(r.driver_id, Number(r.sum));
  return out;
}

/** What he still owes on his open payouts below 0 in `currency`, less what he paid on them since (0 when nothing). */
export async function minusPayoutsOwed(ex: Executor, driverId: string, currency: string): Promise<number> {
  const row = await ex.selectFrom("payouts as p").select(sql<string>`coalesce(sum(p.amount_minor + ${PAID_AFTER_PAYOUT}), 0)`.as("sum"))
    .where("p.driver_id", "=", driverId).where("p.currency", "=", currency).where("p.amount_minor", "<", "0").where("p.status", "in", ["pending", "pending_approval"]).executeTakeFirst();
  return Math.max(0, -Number(row?.sum ?? 0));
}

/** What each driver owes Movera in `currency` (0 when nothing): max(0, −S) of netByDriver. */
export async function owedByDriver(ex: Executor, driverIds: readonly string[], currency: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const [id, net] of await netByDriver(ex, driverIds, currency)) out.set(id, Math.max(0, -net));
  return out;
}

/**
 * Contract v0.18.139 `driverWalletBalance` (owner 2026-11-20 "Yes, server + app (Rec.)"): the driver's balance with
 * Movera now in `currency`, the two sides of the one sum S (netByDriver): owedToMovera = max(0, −S) — always equal to
 * owedByDriver, the number of the admin owing list and of the owes-limit — and moveraOwesYou = max(0, S).
 */
export async function moveraBalanceOf(ex: Executor, driverId: string, currency: string): Promise<{ owedToMovera: Money; moveraOwesYou: Money }> {
  const net = (await netByDriver(ex, [driverId], currency)).get(driverId) ?? 0;
  return { owedToMovera: { amountMinor: Math.max(0, -net), currency }, moveraOwesYou: { amountMinor: Math.max(0, net), currency } };
}

/** One driver's owed in his country's currency and his country's limit. */
export async function owesState(ex: Executor, driverId: string): Promise<{ owed: Money; limit: OwesLimit; over: boolean } | null> {
  const row = await ex.selectFrom("drivers").select(["country"]).where("driver_id", "=", driverId).executeTakeFirst();
  const limit = await owesLimitOf(ex, row?.country ?? null);
  if (!limit.max) return null;
  const owed = (await owedByDriver(ex, [driverId], limit.max.currency)).get(driverId) ?? 0;
  return { owed: { amountMinor: owed, currency: limit.max.currency }, limit, over: limit.enabled && owed >= limit.max.amountMinor };
}

/**
 * Of `driverIds`, those who may get NO offer for this trip: only a pay-in-car trip, only while the trip country's limit is
 * on, only drivers whose owed is at or above it (debtModel.driverOwes.cashOffers). Empty for every other trip.
 */
export async function overOwesLimit(ex: Executor, trip: { zone_id: string; payment_method: string }, driverIds: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (trip.payment_method !== "cash" || driverIds.length === 0) return out;
  const zone = await ex.selectFrom("zones").select("country").where("zone_id", "=", trip.zone_id).executeTakeFirst();
  const limit = await owesLimitOf(ex, zone?.country ?? null);
  if (!limit.enabled || !limit.max) return out;
  for (const [id, owed] of await owedByDriver(ex, driverIds, limit.max.currency)) if (owed >= limit.max.amountMinor) out.set(id, owed);
  return out;
}

/** The 409 details of debtModel.driverOwes.cashOffers ("owed:<minor> <CUR>", "limit:<minor> <CUR>"). */
export const owesDetails = (owed: number, limit: Money): string[] => [`owed:${owed} ${limit.currency}`, `limit:${limit.amountMinor} ${limit.currency}`];

/** S2: every driver of the country with an open pay-in-car offer gets the withdraw check (after a limit switched on / lowered). */
export async function checkCountryCashOffers(trx: Trx, country: string, now: Date): Promise<number> {
  const rows = await trx.selectFrom("offers").innerJoin("trips", "trips.trip_id", "offers.trip_id").innerJoin("zones", "zones.zone_id", "trips.zone_id")
    .select("offers.driver_id").distinct().where("offers.status", "=", "open").where("trips.payment_method", "=", "cash").where("zones.country", "=", country).execute();
  for (const r of rows) await scheduleTimer(trx, { kind: WITHDRAW_CASH, refId: r.driver_id, dueAt: now, payload: {} });
  return rows.length;
}

/**
 * debtModel.driverOwes.cashOffers "it applies at once": once his owed may have risen (a paid end of a pay-in-car trip,
 * an admin entry), a withdraw job closes his OPEN pay-in-car offers if he is at or over the limit (re-checked when it
 * runs; lock order trip → offer → driver, like going offline). Accepted trips (the current one, a queued one, a booked
 * ride he holds) are never touched (owner 15:01 "He keeps it").
 */
export async function checkCashOffersSoon(trx: Trx, driverId: string, now: Date): Promise<void> {
  const open = await trx.selectFrom("offers").innerJoin("trips", "trips.trip_id", "offers.trip_id").select("offers.offer_id")
    .where("offers.driver_id", "=", driverId).where("offers.status", "=", "open").where("trips.payment_method", "=", "cash").executeTakeFirst();
  if (open) await scheduleTimer(trx, { kind: WITHDRAW_CASH, refId: driverId, dueAt: now, payload: {} });
}
