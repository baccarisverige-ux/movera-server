import { recordPaidToMovera } from "../admin/driversOwing.js";
import { nextPayoutOf, payoutSentNotice } from "../admin/payouts.js";
import { freezePayoutSummary } from "../admin/payoutSummary.js";
import type { Executor, Trx } from "../db/db.js";
import { countryHome } from "../drivers/payRequest.js";
import { sql } from "kysely";
import { moveraBalanceOf, owedByDriver, PAID_AFTER_PAYOUT } from "../drivers/owes.js";
import { ApiError } from "../http/errors.js";
import { cardFlows } from "./rideCard.js";
import { alertOnce } from "./cardEvents.js";
import type { StripeCardApi } from "./stripe.js";
import "./cardSchema.js";

/**
 * v0.18.223 (contract.json#cardPayments.payout + driverApp): the driver's bank for card rides is a Stripe Connect Express
 * account (separate charges and transfers: Movera charges the rider, so Movera pays the Stripe fee; never the driver).
 *
 * The weekly transfer pays the existing weekly payout rows (admin/payouts.ts, the hourly payout job): each is already
 * the driver's money of his period (fare minus commission) less the cash he took, one per driver, period and currency
 * (payouts_weekly_once). Here, for a driver with an ACTIVE account: every pending payout above 0 that has no transfer
 * yet is transferred, less any cash commission he still owes (recorded as "Driver paid Movera", netted), and marked
 * paid (by stripe_connect). A driver without an active account keeps his payouts pending: that is his heldBalance, and
 * all of it is paid in the first run after his account is active. card_transfers keeps one transfer per payout.
 */

export type PayoutAccountStatus = "none" | "pending" | "active";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

async function homeOf(ex: Executor, driverId: string) {
  const row = await ex.selectFrom("drivers").select(["country"]).where("driver_id", "=", driverId).executeTakeFirst();
  const home = row?.country ? await countryHome(ex, row.country) : null;
  return row?.country && home ? { country: row.country, currency: home.currency } : null;
}

/** Pending payouts above 0 not transferred yet (the money kept for him). */
async function pendingPayouts(ex: Executor, driverId: string, currency?: string) {
  let q = ex
    .selectFrom("payouts")
    .select(["payout_id", "driver_id", "zone_id", "currency", "amount_minor", "period_start"])
    .where("driver_id", "=", driverId)
    .where("status", "=", "pending")
    .where("amount_minor", ">", "0")
    .where(({ not, exists, selectFrom }) => not(exists(selectFrom("card_transfers").select("card_transfers.payout_id").whereRef("card_transfers.payout_id", "=", "payouts.payout_id"))));
  if (currency) q = q.where("currency", "=", currency);
  return q.orderBy("period_start").execute();
}

/** GET /driver/payout-account (DriverPayoutAccount). A pending account is asked again at Stripe (it may be done now). */
export async function driverPayoutAccount(trx: Trx, driverId: string, now: Date) {
  let account = await trx.selectFrom("driver_payout_accounts").selectAll().where("driver_id", "=", driverId).executeTakeFirst();
  const card = cardFlows();
  if (account?.status === "pending" && card && (await card.account(account.account_id)).payoutsEnabled) {
    await trx.updateTable("driver_payout_accounts").set({ status: "active", updated_at: now }).where("driver_id", "=", driverId).execute();
    account = { ...account, status: "active" };
  }
  const status: PayoutAccountStatus = account?.status ?? "none";
  const home = await homeOf(trx, driverId);
  const currency = home?.currency ?? "SEK";
  const pending = (await pendingPayouts(trx, driverId, currency)).reduce((sum, p) => sum + Number(p.amount_minor), 0);
  const unpaid = (await moveraBalanceOf(trx, driverId, currency)).moveraOwesYou.amountMinor;
  const next = status === "active" ? await nextPayoutOf(trx, driverId, now) : null;
  return {
    status,
    heldBalance: { amountMinor: status === "active" ? 0 : pending + unpaid, currency },
    nextPayoutAt: next ? next.nextPayoutAt : status === "active" ? new Date(now.getTime() + WEEK_MS).toISOString() : null,
  };
}

/** POST /driver/payout-account/onboarding-link: the Stripe Express account (made once) and a fresh onboarding link. */
export async function onboardingLink(trx: Trx, driverId: string, urls: { refreshUrl: string; returnUrl: string }, now: Date) {
  const card = cardFlows();
  if (!card) throw new ApiError("unavailable", "Adding a bank is not available now.", { reason: "payout_onboarding_unavailable" });
  await trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", driverId).forUpdate().executeTakeFirst();
  let account = await trx.selectFrom("driver_payout_accounts").selectAll().where("driver_id", "=", driverId).executeTakeFirst();
  if (!account) {
    const home = await homeOf(trx, driverId);
    if (!home) throw new ApiError("not_found", "No country yet.", { reason: "no_country" });
    const made = await card.createAccount({ driverId, country: home.country, idempotencyKey: `connect_account:${driverId}` });
    account = await trx.insertInto("driver_payout_accounts").values({ driver_id: driverId, account_id: made.id, status: "pending", created_at: now, updated_at: now }).returningAll().executeTakeFirstOrThrow();
  }
  const link = await card.accountLink({ accountId: account.account_id, ...urls });
  return { url: link.url, expiresAt: link.expiresAt.toISOString() };
}

/** Stripe's account.updated webhook: payouts on = the account is active. */
export async function accountUpdated(trx: Trx, object: Record<string, unknown>, now: Date): Promise<void> {
  const id = String(object["id"] ?? "");
  if (!id) return;
  // Fable security 5: Stripe asking for more (disabled_reason) or payouts off sets the account back to pending.
  const requirements = (object["requirements"] ?? {}) as Record<string, unknown>;
  const on = object["payouts_enabled"] === true && !requirements["disabled_reason"];
  await trx.updateTable("driver_payout_accounts").set({ status: on ? "active" : "pending", updated_at: now }).where("account_id", "=", id).where("status", "=", on ? "pending" : "active").execute();
}

/** One driver's transfers (driver row locked first, as the payout step and "Driver paid Movera"). */
export async function transferDriver(trx: Trx, card: StripeCardApi, driverId: string, now: Date, skipCurrencies: ReadonlySet<string> = new Set()): Promise<number> {
  const driver = await trx.selectFrom("drivers").select(["driver_id", "zone_ids"]).where("driver_id", "=", driverId).forUpdate().executeTakeFirst();
  const account = await trx.selectFrom("driver_payout_accounts").selectAll().where("driver_id", "=", driverId).executeTakeFirst();
  if (!driver || account?.status !== "active") return 0;
  let sent = 0;
  for (const listed of await pendingPayouts(trx, driverId)) {
    // Fable 2026-12-14 (3): the payout row locked and read again (an admin "Mark as paid" in between wins, never both).
    const payout = await trx.selectFrom("payouts").select(["payout_id", "zone_id", "currency", "amount_minor", "period_start", "status"]).where("payout_id", "=", listed.payout_id).forUpdate().executeTakeFirst();
    if (!payout || payout.status !== "pending" || Number(payout.amount_minor) <= 0 || skipCurrencies.has(payout.currency)) continue;
    if (await trx.selectFrom("card_transfers").select("payout_id").where("payout_id", "=", payout.payout_id).executeTakeFirst()) continue;
    const gross = Number(payout.amount_minor);
    // Fable 2026-12-14 (4): the payout already has this period's cash taken off; only OLDER owes (negative payouts of
    // earlier periods still pending) are taken from it, recorded as "Driver paid Movera". Never the current period twice.
    const owed = await olderOwes(trx, driverId, payout.currency, payout.period_start);
    const netted = Math.min(owed, gross);
    const amount = gross - netted;
    if (netted > 0) {
      const owedBefore = (await owedByDriver(trx, [driverId], payout.currency)).get(driverId) ?? 0;
      await recordPaidToMovera(trx, { adminId: null, driverId, zone: payout.zone_id ?? driver.zone_ids[0] ?? null, currency: payout.currency, amountMinor: netted, owedBefore, reason: `Netted from card payout ${payout.payout_id}`, action: "driver.paid_movera_card_payout" }, now);
    }
    if (amount > 0) {
      const transfer = await card.transfer({ amountMinor: amount, currency: payout.currency, destination: account.account_id, metadata: { purpose: "driver_payout", payoutId: payout.payout_id, driverId }, idempotencyKey: `card_payout:${payout.payout_id}` });
      await trx.insertInto("card_transfers").values({ payout_id: payout.payout_id, driver_id: driverId, account_id: account.account_id, transfer_id: transfer.id, currency: payout.currency, amount_minor: amount, created_at: now }).execute();
    }
    await trx.updateTable("payouts").set({ status: "paid", paid_at: now, paid_by: "stripe_connect" }).where("payout_id", "=", payout.payout_id).execute();
    await freezePayoutSummary(trx, { payout_id: payout.payout_id, currency: payout.currency });
    await payoutSentNotice(trx, { payout_id: payout.payout_id, driver_id: driverId, amount_minor: amount, currency: payout.currency }, now);
    sent++;
  }
  return sent;
}

/** What he still owes from periods before `before`: his pending negative payouts less what he paid on them since. */
export async function olderOwes(ex: Executor, driverId: string, currency: string, before: Date): Promise<number> {
  const row = await ex
    .selectFrom("payouts as p")
    .select(sql<string>`coalesce(sum(p.amount_minor + ${PAID_AFTER_PAYOUT}), 0)`.as("sum"))
    .where("p.driver_id", "=", driverId)
    .where("p.currency", "=", currency)
    .where("p.amount_minor", "<", "0")
    .where("p.status", "in", ["pending", "pending_approval"])
    .where("p.period_start", "<", before)
    .executeTakeFirst();
  return Math.max(0, -Number(row?.sum ?? 0));
}

/** The transfer run: every driver with an active account and a pending payout. */
export async function transferRun(trx: Trx, now: Date, limit = 50): Promise<number> {
  const card = cardFlows();
  if (!card) return 0;
  const drivers = await trx
    .selectFrom("driver_payout_accounts as a")
    .innerJoin("payouts as p", "p.driver_id", "a.driver_id")
    .select("a.driver_id")
    .distinct()
    .where("a.status", "=", "active")
    .where("p.status", "=", "pending")
    .where("p.amount_minor", ">", "0")
    .limit(limit)
    .execute();
  // Fable security 10: the platform balance must cover the planned transfers of each currency; if not, an alert for the
  // admin and that currency waits for the next run (never a half run).
  const planned = await trx
    .selectFrom("payouts as p")
    .innerJoin("driver_payout_accounts as a", "a.driver_id", "p.driver_id")
    .select(["p.currency", sql<string>`sum(p.amount_minor)`.as("sum")])
    .where("a.status", "=", "active")
    .where("p.status", "=", "pending")
    .where("p.amount_minor", ">", "0")
    .where(({ not, exists, selectFrom }) => not(exists(selectFrom("card_transfers").select("card_transfers.payout_id").whereRef("card_transfers.payout_id", "=", "p.payout_id"))))
    .groupBy("p.currency")
    .execute();
  const short = new Set<string>();
  for (const row of planned) {
    const available = await card.availableBalance(row.currency);
    if (available < Number(row.sum)) {
      short.add(row.currency);
      await alertOnce(trx, `low_balance:${row.currency}:${now.toISOString().slice(0, 10)}`, { title: "Stripe balance is below the planned driver card payouts", detail: `${row.currency}: available ${available}, planned ${row.sum}` }, now);
    }
  }
  let sent = 0;
  for (const d of drivers) sent += await transferDriver(trx, card, d.driver_id, now, short);
  return sent;
}
