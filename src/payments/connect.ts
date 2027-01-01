import { recordPaidToMovera } from "../admin/driversOwing.js";
import { nextPayoutOf, payoutSentNotice } from "../admin/payouts.js";
import { DISPUTE_LABEL } from "../admin/payoutDetails.js";
import { freezePayoutSummary } from "../admin/payoutSummary.js";
import type { Db, Executor, Trx } from "../db/db.js";
import { countryHome } from "../drivers/payRequest.js";
import { sql, type RawBuilder } from "kysely";
import { moveraBalanceOf, owedByDriver, PAID_AFTER_PAYOUT } from "../drivers/owes.js";
import { ApiError } from "../http/errors.js";
import { newId } from "../ids.js";
import { pickNoticeLanguage, TEXT_LANGUAGE } from "../notifications/noticeLanguage.js";
import { cardFlows } from "./rideCard.js";
import { CASH_ONLY_COUNTRIES } from "./cardZone.js";
import { alertOnce } from "./cardEvents.js";
import { CARD_JOB_LOCK, LEASE_MS, noteFailure, noteSuccess, notBackedOff, OpBusy, plannedOp, recordOp, solveRefusedAlert, stripeOnce, withRunLock } from "./cardOps.js";
import { credit } from "../trips/ride/money.js";
import type { StripeCardApi } from "./stripe.js";
import "./cardSchema.js";
import { baselineFromAccount, driverBankHoldView, driverPayable, noBankHoldSql, runningBankHold } from "./bankChange.js";
import { cardJobPaysPayoutSql, payoutDayInZone } from "../config/bankDetailsMode.js";
import { cardBankStopSql } from "../drivers/bankApproved.js";
import { companySendStopSql, companyStopAlerts, forgetNotSent, isCompanyMember, maybeSentSql, payeeOfPayoutSql, payoutPauseView, refuseCompanyMember, sentBefore } from "./companyStop.js";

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

/**
 * SQL: nothing NEW of the payout `payoutId` may be sent: the money is a company's (companyStop.ts), the driver's bank is not
 * approved (drivers/bankApproved.ts), or the bank payouts
 * switch of the payout's zone is off (contract.json#bankPayouts.off; without a zone: the first zone of its driver now). It
 * waits as it is, also in a zone whose drivers type their bank (contract.json#driverBankDetails.beforeTyped.oneWayOnly: paid
 * by hand); a transfer that may already be at Stripe is still looked up and recorded (bankPayouts.inFlight).
 */
// Owner 2026-12-29 (driverBankDetails.approvedBank.stripeZone): the bank Stripe confirmed counts here (cardBankStopSql).
const sendStopSql = (payoutId: RawBuilder<unknown>) =>
  sql<boolean>`(${companySendStopSql(payoutId)} OR ${cardBankStopSql(payoutId)} OR NOT ${cardJobPaysPayoutSql(payoutId)})`;
async function isSendStopped(ex: Executor, payoutId: string): Promise<boolean> {
  return (await sql<{ stop: boolean }>`SELECT ${sendStopSql(sql`${payoutId}`)} AS stop`.execute(ex)).rows[0]!.stop;
}

export type PayoutAccountStatus = "none" | "pending" | "active";

async function homeOf(ex: Executor, driverId: string) {
  const row = await ex.selectFrom("drivers").select(["country"]).where("driver_id", "=", driverId).executeTakeFirst();
  const home = row?.country ? await countryHome(ex, row.country) : null;
  return row?.country && home ? { country: row.country, currency: home.currency } : null;
}

/** Pending payouts above 0 not transferred yet (the money kept for him). */
async function pendingPayouts(ex: Executor, driverId: string, currency?: string) {
  let q = ex
    .selectFrom("payouts")
    .select(["payout_id", "driver_id", "zone_id", "currency", "amount_minor", "period_start", cardJobPaysPayoutSql(sql.ref("payouts.payout_id")).as("job_pays"),
      // Their own bank is not approved (a payout that is a company's waits for its owner's, not for theirs).
      sql<boolean>`(${payeeOfPayoutSql(sql.ref("payouts.payout_id"))} = payouts.driver_id AND ${cardBankStopSql(sql.ref("payouts.payout_id"))})`.as("bank_waits")])
    .where("driver_id", "=", driverId)
    .where("status", "=", "pending")
    .where("amount_minor", ">", "0")
    .where(({ not, exists, selectFrom }) => not(exists(selectFrom("card_transfers").select("card_transfers.payout_id").whereRef("card_transfers.payout_id", "=", "payouts.payout_id"))));
  if (currency) q = q.where("currency", "=", currency);
  return q.orderBy("period_start").execute();
}

/** GET /driver/payout-account (DriverPayoutAccount). A pending account is asked again at Stripe (it may be done now). */
/** GET /driver/payout-account. Fable final review (M10): no transaction open while Stripe answers (plain reads, one write). */
export async function driverPayoutAccount(trx: Executor, driverId: string, now: Date) {
  let account = await trx.selectFrom("driver_payout_accounts").selectAll().where("driver_id", "=", driverId).executeTakeFirst();
  const card = cardFlows();
  const atStripe = account?.status === "pending" && card ? await card.account(account.account_id) : null;
  if (account && atStripe?.payoutsEnabled) {
    const changed = await trx.updateTable("driver_payout_accounts").set({ status: "active", updated_at: now }).where("driver_id", "=", driverId).where("status", "=", "pending").executeTakeFirst();
    // Owner 2026-12-29 (payoutHold.bankChange.firstBankAppRead): as account.updated does, its bank is the baseline now,
    // so the first event about that same bank starts no 72 h pause. Plain writes, one transaction each (M10).
    if (Number(changed.numUpdatedRows) > 0 && atStripe.raw) {
      const raw = atStripe.raw;
      if ((trx as Db).isTransaction) await baselineFromAccount(trx as Trx, raw, now);
      else await (trx as Db).transaction().execute((t) => baselineFromAccount(t, raw, now));
    }
    account = { ...account, status: "active" };
  }
  const status: PayoutAccountStatus = account?.status ?? "none";
  const home = await homeOf(trx, driverId);
  const currency = home?.currency ?? "SEK";
  const payouts = await pendingPayouts(trx, driverId, currency);
  const unpaid = (await moveraBalanceOf(trx, driverId, currency)).moveraOwesYou.amountMinor;
  // Company stop (companyStop.ts): a company's driver with an account opened before is not paid on it: the money is kept.
  const paidHere = status === "active" && !(await isCompanyMember(trx, driverId));
  const next = paidHere ? await nextPayoutOf(trx, driverId, now) : null;
  const nextOn = next !== null && (await payoutDayInZone(trx, next.zoneId));
  const pause = await payoutPauseView(trx, driverId);
  const paused = pause.payoutPause !== undefined || (await runningBankHold(trx, driverId, now));
  // The whole waiting sum while they are not paid here or their payouts are paused, as before.
  const waiting = !paidHere || paused ? payouts.reduce((sum, p) => sum + Number(p.amount_minor), 0) + unpaid : await heldBack(trx, payouts, account!.account_id, now);
  return {
    status,
    // v0.18.226 (payoutHold.bankChange.driverApp): DriverPayoutAccount.bankHold while a bank change pause runs.
    ...(await driverBankHoldView(trx, driverId, now)),
    heldBalance: { amountMinor: waiting, currency }, // also the waiting sum while paused
    // Never a made-up date: null while the payouts are paused (by an admin, after leaving a company, a bank change).
    // v0.18.271 (contract.json#bankPayouts.driverView): null too while the zone of his next payout has the switch off; a typed zone, paid by hand, shows the day (driverBankDetails.approvedBank.payoutDay).
    nextPayoutAt: nextOn ? next!.nextPayoutAt : null,
    ...pause,
  };
}

/** POST /driver/payout-account/onboarding-link: the Stripe Express account (made once) and a fresh onboarding link. */
/**
 * POST /driver/payout-account/onboarding-link. Fable 2 M10: no transaction and no row lock while Stripe answers (the
 * account is made with a key per driver, so a second call gets the same one; the unique row keeps it one). Fable 2
 * (SHOULD, contract.json#cardPayments.driverPayoutCountries): a driver of a cash-only country (Tunisia) cannot start
 * Stripe onboarding (409 payout_country_not_supported). Company stop: nor can a company's driver who is not its owner
 * (409 payout_goes_to_company), also with an account opened before (it stays as it is).
 */
export async function onboardingLink(db: Executor, driverId: string, urls: { refreshUrl: string; returnUrl: string }, now: Date) {
  const card = cardFlows();
  if (!card) throw new ApiError("unavailable", "Adding a bank is not available now.", { reason: "payout_onboarding_unavailable" });
  await refuseCompanyMember(db, driverId, "You drive for a company, so your payouts go to the company. Only its owner can add a bank.");
  let account = await db.selectFrom("driver_payout_accounts").selectAll().where("driver_id", "=", driverId).executeTakeFirst();
  if (!account) {
    const home = await homeOf(db, driverId);
    if (!home) throw new ApiError("not_found", "No country yet.", { reason: "no_country" });
    if (CASH_ONLY_COUNTRIES.includes(home.country)) throw new ApiError("conflict", "Bank payouts are not offered in your country.", { reason: "payout_country_not_supported" });
    const made = await card.createAccount({ driverId, country: home.country, idempotencyKey: `connect_account:${driverId}` });
    await db.insertInto("driver_payout_accounts").values({ driver_id: driverId, account_id: made.id, status: "pending", created_at: now, updated_at: now }).onConflict((oc) => oc.column("driver_id").doNothing()).execute();
    account = await db.selectFrom("driver_payout_accounts").selectAll().where("driver_id", "=", driverId).executeTakeFirstOrThrow();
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
  const changed = await trx.updateTable("driver_payout_accounts").set({ status: on ? "active" : "pending", updated_at: now }).where("account_id", "=", id).where("status", "=", on ? "pending" : "active").executeTakeFirst();
  // v0.18.226 (payoutHold.bankChange.firstBank): turning active, its default bank is the baseline (no pause).
  if (on && Number(changed.numUpdatedRows) > 0) await baselineFromAccount(trx, object, now);
}

type TransferItem = { tripId: string; amountMinor: number; held: boolean; reason?: "dispute" | "unsettled" };
type TransferPlan = { payoutId: string; driverId: string; zoneId: string | null; currency: string; accountId: string; gross: number; netted: number; amount: number; items: TransferItem[] };

/**
 * Fable deep audit H2: the rides of a payout (its earnings entries per trip). Held out of the transfer (its share,
 * never more than the payout): a ride with an open card dispute (until it closes), and a card ride whose money is not
 * yet settled in Movera's Stripe balance (trips.card_available_on after now; drivers are paid only from settled funds).
 */
async function itemsOf(ex: Executor, payoutId: string, cap: number, now: Date): Promise<TransferItem[]> {
  const rows = await ex
    .selectFrom("earnings_entries as e")
    .select(["e.trip_id", sql<string>`sum(e.amount_minor)`.as("sum"), sql<boolean>`exists (select 1 from card_disputes d where d.trip_id = e.trip_id and d.closed_at is null)`.as("disputed"), sql<boolean>`exists (select 1 from trips t where t.trip_id = e.trip_id and t.card_available_on > ${now})`.as("unsettled")])
    .where("e.payout_id", "=", payoutId)
    .where("e.trip_id", "is not", null)
    .groupBy("e.trip_id")
    .orderBy("e.trip_id")
    .execute();
  let room = cap;
  return rows.map((r) => {
    const amount = Number(r.sum);
    const reason = r.disputed ? ("dispute" as const) : r.unsettled ? ("unsettled" as const) : null;
    const held = reason !== null && amount > 0 && room > 0;
    const heldAmount = held ? Math.min(amount, room) : amount;
    if (held) room -= heldAmount;
    return { tripId: r.trip_id!, amountMinor: heldAmount, held, ...(held ? { reason: reason! } : {}) };
  });
}

type PlanInput = { payoutId: string; driverId: string; zoneId: string | null; currency: string; accountId: string; gross: number; periodStart: Date };

/**
 * What the transfer of one payout is: the plan an earlier run stored (reused as it is), else a new one. The ONE place that
 * works it out: the claim sends it, and the balance check before the run (plannedOf) adds the same plans up. `nettedBefore`
 * = older owes already taken off by the driver's earlier payouts of the same run that are not recorded yet (the check only;
 * in the run itself they are recorded, so olderOwes no longer counts them).
 */
async function planOf(ex: Executor, p: PlanInput, now: Date, nettedBefore = 0): Promise<{ plan: TransferPlan; stored: boolean; sent: boolean }> {
  const before = await ex.selectFrom("card_ops").select(["payload", "status"]).where("op_key", "=", `card_payout:${p.payoutId}`).executeTakeFirst();
  if (before?.payload) return { plan: before.payload as TransferPlan, stored: true, sent: before.status === "done" };
  const { gross } = p;
  // Fable 2026-12-14 (4): the payout already has this period's cash taken off; the owes of OTHER payouts (negative
  // payouts still pending) are taken from it, recorded as "Driver paid Movera". Never the current period twice.
  // Owner 2026-12-29 (fault 6, contract.json#debtModel.driverOwesNetting): every open payout below 0, later ones too.
  const netted = Math.min(Math.max(0, (await olderOwes(ex, p.driverId, p.currency, p.periodStart)) - nettedBefore), gross);
  const items = await itemsOf(ex, p.payoutId, gross - netted, now);
  const heldOut = items.filter((i) => i.held).reduce((sum, i) => sum + i.amountMinor, 0);
  return { plan: { payoutId: p.payoutId, driverId: p.driverId, zoneId: p.zoneId, currency: p.currency, accountId: p.accountId, gross, netted, amount: gross - netted - heldOut, items }, stored: false, sent: false };
}

/**
 * Claim (one short transaction, driver then payout locked): the payout is still pending and untransferred; the plan
 * (netted older owes, held-out rides, the amount) is written once as the card_ops row of key card_payout:<payout>.
 * A plan written by an earlier run is reused as it is (the same amount under the same key).
 * Company stop, or the zone's bank payouts switch off (sendStopSql): the payout gets no new claim; an earlier one comes back `stopped`: it is
 * only recorded if Stripe already made it, never sent.
 */
async function claimTransfer(db: Db, driverId: string, payoutId: string, skipCurrencies: ReadonlySet<string>, now: Date): Promise<{ plan: TransferPlan; stopped: boolean } | null> {
  return db.transaction().execute(async (trx) => {
    const driver = await trx.selectFrom("drivers").select(["driver_id", "zone_ids", "payout_hold_at"]).where("driver_id", "=", driverId).forUpdate().executeTakeFirst();
    const account = await trx.selectFrom("driver_payout_accounts").selectAll().where("driver_id", "=", driverId).executeTakeFirst();
    if (!driver || account?.status !== "active") return null;
    // v0.18.226 (contract.json#payoutHold.bankChange.payable; Fable step 2): a driver with a manual hold or a running bank
    // change pause is not transferred, also a payout made pending before the hold (under his row lock).
    if (driver.payout_hold_at !== null || (await runningBankHold(trx, driverId, now))) return null;
    // Fable 2026-12-14 (3): the payout row locked and read again (an admin "Mark as paid" in between wins, never both).
    const payout = await trx.selectFrom("payouts").select(["payout_id", "zone_id", "currency", "amount_minor", "period_start", "status"]).where("payout_id", "=", payoutId).forUpdate().executeTakeFirst();
    if (!payout || payout.status !== "pending" || Number(payout.amount_minor) <= 0 || skipCurrencies.has(payout.currency)) return null;
    if (await trx.selectFrom("card_transfers").select("payout_id").where("payout_id", "=", payoutId).executeTakeFirst()) return null;
    const key = `card_payout:${payoutId}`;
    const stopped = await isSendStopped(trx, payoutId);
    const { plan, stored } = await planOf(trx, { payoutId, driverId, zoneId: payout.zone_id ?? driver.zone_ids[0] ?? null, currency: payout.currency, accountId: account.account_id, gross: Number(payout.amount_minor), periodStart: payout.period_start }, now);
    if (stored) {
      if (stopped) return plan.amount > 0 ? { plan, stopped } : null;
      await forgetNotSent(trx, key);
      return { plan, stopped };
    }
    if (stopped) return null;
    await trx.insertInto("card_ops").values({ op_key: key, kind: "transfer", ref_id: payoutId, status: "pending", stripe_id: null, result: null, payload: JSON.stringify(plan), created_at: now, done_at: null }).onConflict((oc) => oc.column("op_key").doNothing()).execute();
    return { plan, stopped };
  });
}

/**
 * One driver's transfers. Fable deep audit C1 / H3: per payout, claim (short transaction) → the Stripe transfer (no
 * transaction, no lock; outbox key card_payout:<payout>, transfer_group the same) → record (short transaction: the
 * payout locked again, netted owes recorded, card_transfers + card_transfer_items, paid, summary, notice).
 */
export async function transferDriver(db: Db, card: StripeCardApi, driverId: string, now: Date, skipCurrencies: ReadonlySet<string> = new Set()): Promise<number> {
  let sent = 0;
  for (const listed of await pendingPayouts(db, driverId)) {
    const claim = await claimTransfer(db, driverId, listed.payout_id, skipCurrencies, now);
    if (!claim) continue;
    const plan = claim.plan;
    const key = `card_payout:${plan.payoutId}`;
    let transferId: string | null = null;
    if (claim.stopped) {
      transferId = await sentBefore(db, card, key, now);
      if (!transferId) continue;
    } else if (plan.amount > 0) {
      const op = await stripeOnce(
        db,
        { key, kind: "transfer", ref: plan.payoutId },
        now,
        async (_p, stripeKey) => ({ id: (await card.transfer({ amountMinor: plan.amount, currency: plan.currency, destination: plan.accountId, metadata: { purpose: "driver_payout", payoutId: plan.payoutId, driverId, op: key }, idempotencyKey: stripeKey, transferGroup: key })).id, ok: true }),
        async () => {
          const found = await card.findTransferByGroup(key);
          return found ? { id: found.id, ok: true } : null;
        },
        // Fable security H1: a refusal is retried with a new key after the back-off (the driver's), one alert.
        { alert: { driverId, zoneId: plan.zoneId, title: "Stripe refused a driver card payout transfer" } },
      );
      if (op.status !== "done" || !op.stripeId) continue;
      transferId = op.stripeId;
    } else {
      await recordOp(db, key, { id: "", ok: true }, now);
    }
    const recorded = await db.transaction().execute(async (trx) => {
      await trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", driverId).forUpdate().executeTakeFirst();
      const payout = await trx.selectFrom("payouts").select(["status"]).where("payout_id", "=", plan.payoutId).forUpdate().executeTakeFirst();
      if (await trx.selectFrom("card_transfers").select("payout_id").where("payout_id", "=", plan.payoutId).executeTakeFirst()) return false;
      if (payout?.status !== "pending") {
        if (transferId) await alertOnce(trx, `transfer_unrecorded:${plan.payoutId}`, { driverId, title: "A driver card transfer was sent for a payout no longer pending", detail: `${plan.payoutId} · ${transferId}` }, now);
        return false;
      }
      if (plan.netted > 0) {
        const owedBefore = (await owedByDriver(trx, [driverId], plan.currency)).get(driverId) ?? 0;
        await recordPaidToMovera(trx, { adminId: null, driverId, zone: plan.zoneId, currency: plan.currency, amountMinor: plan.netted, owedBefore, reason: `Netted from card payout ${plan.payoutId}`, action: "driver.paid_movera_card_payout" }, now);
      }
      if (transferId) await trx.insertInto("card_transfers").values({ payout_id: plan.payoutId, driver_id: driverId, account_id: plan.accountId, transfer_id: transferId, currency: plan.currency, amount_minor: plan.amount, created_at: now }).execute();
      for (const item of plan.items) {
        await trx.insertInto("card_transfer_items").values({ payout_id: plan.payoutId, trip_id: item.tripId, driver_id: driverId, currency: plan.currency, amount_minor: item.amountMinor, held: item.held, hold_reason: item.reason ?? null, created_at: now }).onConflict((oc) => oc.columns(["payout_id", "trip_id"]).doNothing()).execute();
      }
      await trx.updateTable("payouts").set({ status: "paid", paid_at: now, paid_by: "stripe_connect" }).where("payout_id", "=", plan.payoutId).execute();
      await freezePayoutSummary(trx, { payout_id: plan.payoutId, currency: plan.currency });
      const heldOut = plan.items.filter((i) => i.held).reduce((sum, i) => sum + i.amountMinor, 0);
      await payoutSentNotice(trx, { payout_id: plan.payoutId, driver_id: driverId, amount_minor: plan.amount, currency: plan.currency, held_minor: heldOut }, now);
      return true;
    });
    if (recorded) sent++;
  }
  return sent;
}

type HeldShare = { payout_id: string; trip_id: string; driver_id: string; currency: string; account_id: string };
/** What a release was last planned with; `changed`: no longer the first amount, so it goes out under a key of its own. */
type ReleasePayload = { amountMinor: number; changed?: true; notSent?: number[] };
const releaseKey = (i: HeldShare) => `card_hold_release:${i.payout_id}:${i.trip_id}`;

/**
 * A planned release that was not finished and whose amount is no longer his (a lost dispute kept a part since). Stripe is
 * asked first, with the op leased (nobody sends it meanwhile) and no transaction open. Made after all: it is recorded as
 * it was sent. Not there: the plan takes the present amount in ONE write, so there is never an old and a new plan side by
 * side; the send then uses a key that names that amount (releaseHeldShares).
 */
async function replanRelease(db: Db, card: StripeCardApi, key: string, amount: number, now: Date): Promise<void> {
  const op = () => db.updateTable("card_ops").where("op_key", "=", key).where("status", "=", "pending");
  const leased = await op().set({ lease_until: new Date(now.getTime() + LEASE_MS) }).where((eb) => eb.or([eb("lease_until", "is", null), eb("lease_until", "<=", now)])).returning("payload").executeTakeFirst();
  if (!leased) throw new OpBusy(key);
  try {
    const found = await card.findTransferByGroup(key);
    if (found) {
      await recordOp(db, key, { id: found.id, ok: true }, now);
      await solveRefusedAlert(db, key, "card_job", now);
      return;
    }
    const old = leased.payload as ReleasePayload;
    const payload: ReleasePayload = { amountMinor: amount, changed: true, notSent: [...(old.notSent ?? []), old.amountMinor] };
    await op().set({ payload: JSON.stringify(payload) }).execute();
  } finally {
    await db.updateTable("card_ops").set({ lease_until: null }).where("op_key", "=", key).execute();
  }
}

/**
 * Records a finished release (trip, then share locked, as a lost dispute locks them). Stripe sent more than is his now, when
 * a dispute was lost after that send: that part was not kept but paid, so it is a share already paid and comes off his next
 * payout ("Other", contract.json#cardPayments.disputes), on the record of the dispute that kept it. False: done already.
 */
async function recordRelease(db: Db, item: HeldShare, transferId: string | null, now: Date): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    await trx.selectFrom("trips").select("trip_id").where("trip_id", "=", item.trip_id).forUpdate().execute();
    const share = await trx.selectFrom("card_transfer_items").select(["amount_minor", "forfeited_minor", "outcome"]).where("payout_id", "=", item.payout_id).where("trip_id", "=", item.trip_id).forUpdate().executeTakeFirst();
    if (!share || share.outcome === "released") return false;
    const his = Number(share.amount_minor) - Number(share.forfeited_minor);
    // What was really sent, as its answer was recorded; found at Stripe later: what the plan said (never replaced once sent).
    const op = transferId ? await plannedOp(trx, releaseKey(item)) : null;
    const sent = typeof op?.result["sentMinor"] === "number" ? op.result["sentMinor"] : (op?.amountMinor ?? his);
    const over = Math.max(0, sent - his);
    await trx.updateTable("card_transfer_items").set({ outcome: "released", release_transfer_id: transferId, released_at: now, forfeited_minor: sql`forfeited_minor - ${over}` }).where("payout_id", "=", item.payout_id).where("trip_id", "=", item.trip_id).execute();
    if (over === 0) return true;
    const disputes = await trx.selectFrom("card_dispute_adjustments").select(["dispute_id", "held_kept_minor", "entry_id"]).where("trip_id", "=", item.trip_id).where("held_kept_minor", ">", "0").orderBy("created_at").orderBy("dispute_id").forUpdate().execute();
    let left = over;
    for (const d of disputes) {
      const part = Math.min(left, Number(d.held_kept_minor));
      if (part <= 0) break;
      left -= part;
      const entryId = await credit(trx, { driverId: item.driver_id, tripId: item.trip_id, kind: "adjustment", currency: item.currency, amount: -part }, now);
      // A dispute names one payout line. One that had its own already keeps that one; the new entry gets its own "Other" line.
      if (d.entry_id !== null && entryId) await disputeLine(trx, item, { entryId, amountMinor: -part }, now);
      await trx.updateTable("card_dispute_adjustments").set({ held_kept_minor: sql`held_kept_minor - ${part}`, ...(d.entry_id === null ? { payout_line_minor: sql`payout_line_minor + ${part}`, entry_id: entryId ?? null } : {}) }).where("dispute_id", "=", d.dispute_id).execute();
    }
    // Never dropped: without a dispute that kept it, nothing is written and the job's own alert tells the admin after 8 tries.
    if (left > 0) throw new Error("a held share was sent with a part no lost dispute has on record");
    await trx.updateTable("trips").set({ driver_adjustments_minor: sql`driver_adjustments_minor - ${over}` }).where("trip_id", "=", item.trip_id).execute();
    return true;
  });
}

/** A second payout line of one lost dispute: listed under "Other" as that dispute's first line is (admin/payoutDetails.ts). */
async function disputeLine(trx: Trx, item: HeldShare, entry: { entryId: string; amountMinor: number }, now: Date): Promise<void> {
  const who = await trx.selectFrom("drivers").select([TEXT_LANGUAGE, "country"]).where("driver_id", "=", item.driver_id).executeTakeFirst();
  const reason = DISPUTE_LABEL[pickNoticeLanguage(who?.language, who?.country)];
  await trx.insertInto("payout_adjustments").values({ adjustment_id: newId("adj", now.getTime()), driver_id: item.driver_id, type: "dispute", reason, trip_id: item.trip_id, currency: item.currency, amount_minor: entry.amountMinor, entry_id: entry.entryId, created_by: null, created_at: now }).execute();
}

/**
 * Shares lost disputes kept whole while an earlier try of their release may have reached Stripe: never sent, only recorded.
 * A query of its own: as an OR in the one below it made Postgres compile that whole query first (17 s instead of 20 ms).
 */
async function keptButMaybeSent(db: Db, now: Date, limit: number): Promise<HeldShare[]> {
  return db
    .selectFrom("card_transfer_items as i")
    .innerJoin("driver_payout_accounts as a", "a.driver_id", "i.driver_id")
    .select(["i.payout_id", "i.trip_id", "i.driver_id", "i.currency", "a.account_id"])
    .where("i.held", "=", true)
    .where("i.outcome", "=", "forfeited")
    .where(maybeSentSql(sql`'card_hold_release:' || i.payout_id || ':' || i.trip_id`))
    .where(notBackedOff(sql<string>`'release:' || i.payout_id || ':' || i.trip_id`, now))
    .limit(limit)
    .execute();
}

/**
 * Fable deep audit H2: a held-out ride share is sent once its money is settled (trips.card_available_on reached) and no
 * dispute of that ride is open; after a lost dispute only its rest (amount − forfeited_minor) is sent (cardEvents.ts). Outbox key
 * card_hold_release:<payout>:<trip>.
 */
export async function releaseHeldShares(db: Db, card: StripeCardApi, now: Date, limit = 50): Promise<number> {
  const waiting = await db
    .selectFrom("card_transfer_items as i")
    .innerJoin("driver_payout_accounts as a", "a.driver_id", "i.driver_id")
    .select(["i.payout_id", "i.trip_id", "i.driver_id", "i.currency", "i.amount_minor", "i.forfeited_minor", "a.account_id", maybeSentSql(sql`'card_hold_release:' || i.payout_id || ':' || i.trip_id`).as("maybe_sent")])
    .where("i.held", "=", true)
    .where("i.outcome", "is", null)
    .where("a.status", "=", "active")
    .where(({ not, exists, selectFrom }) => not(exists(selectFrom("card_disputes as d").select("d.dispute_id").whereRef("d.trip_id", "=", "i.trip_id").where("d.closed_at", "is", null))))
    .where(sql<boolean>`not exists (select 1 from trips t where t.trip_id = i.trip_id and t.card_available_on > ${now})`)
    .where(notBackedOff(sql<string>`'release:' || i.payout_id || ':' || i.trip_id`, now))
    // v0.18.226 (payoutHold.bankChange.payable): never released to a driver with a manual hold or a bank change pause.
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM drivers hd WHERE hd.driver_id = i.driver_id AND hd.payout_hold_at IS NOT NULL)`)
    .where(noBankHoldSql(sql.ref("i.driver_id"), now))
    .execute();
  // Company stop, or the zone's bank payouts switch off: the share waits; only one that may already be at Stripe is looked at
  // (to record it). Asked by batch (notStopped), until the run has its `limit`.
  const items: HeldShare[] = [];
  for (let i = 0; i < waiting.length && items.length < limit; i += STOP_BATCH) {
    const batch = waiting.slice(i, i + STOP_BATCH);
    const free = await notStopped(db, batch.map((w) => w.payout_id));
    items.push(...batch.filter((w) => free.has(w.payout_id) || w.maybe_sent).slice(0, limit - items.length));
  }
  items.push(...(await keptButMaybeSent(db, now, limit)));
  let released = 0;
  for (const item of items) {
    const key = releaseKey(item);
    const ref = `release:${item.payout_id}:${item.trip_id}`;
    try {
      // v0.18.226 (payoutHold.bankChange.payable): checked again under his row lock right before the transfer. Owner
      // 2026-12-14: after a lost dispute only the part Movera kept (forfeited_minor) stays; the rest is sent, as it stands
      // now, read under the share's lock (the lost dispute takes it too; share before driver, as there).
      const claim = await db.transaction().execute(async (trx) => {
        const share = await trx.selectFrom("card_transfer_items").select(["amount_minor", "forfeited_minor", "outcome"]).where("payout_id", "=", item.payout_id).where("trip_id", "=", item.trip_id).forUpdate().executeTakeFirst();
        if (!share || share.outcome === "released" || !(await driverPayable(trx, item.driver_id, now))) return null;
        const onlyRecord = share.outcome === "forfeited" || (await isSendStopped(trx, item.payout_id));
        if (!onlyRecord) await forgetNotSent(trx, key);
        return { onlyRecord, amount: Number(share.amount_minor) - Number(share.forfeited_minor) };
      });
      if (claim === null) continue;
      const { amount } = claim;
      let transferId: string | null = null;
      if (claim.onlyRecord) {
        transferId = await sentBefore(db, card, key, now);
        if (!transferId) continue;
      } else if (amount > 0) {
        const planned = await plannedOp(db, key);
        if (planned?.status === "pending" && planned.amountMinor !== null && planned.amountMinor !== amount) await replanRelease(db, card, key, amount, now);
        // Fable final review (SHOULD): the release amount is stored with its key; a rerun sends the stored amount.
        const op = await stripeOnce<ReleasePayload>(
          db,
          { key, kind: "transfer", ref: item.payout_id, payload: { amountMinor: amount } },
          now,
          async (p, stripeKey) => ({ id: (await card.transfer({ amountMinor: p.amountMinor, currency: item.currency, destination: item.account_id, metadata: { purpose: "driver_payout_release", payoutId: item.payout_id, tripId: item.trip_id, driverId: item.driver_id, op: key }, idempotencyKey: p.changed ? `${stripeKey}:a${p.amountMinor}` : stripeKey, transferGroup: key })).id, ok: true, result: { sentMinor: p.amountMinor } }),
          async () => {
            const found = await card.findTransferByGroup(key);
            return found ? { id: found.id, ok: true } : null;
          },
          // Fable security H1: a refusal is retried with a new key after this item's back-off, one alert.
          { alert: { driverId: item.driver_id, title: "Stripe refused the release of a held driver share" } },
        );
        if (op.status !== "done") continue;
        transferId = op.stripeId;
      }
      if (await recordRelease(db, item, transferId, now)) released++;
      await noteSuccess(db, ref, now);
    } catch (error) {
      await noteFailure(db, ref, error, now).catch(() => 0);
      console.warn(JSON.stringify({ msg: "card release: item failed; the next run tries again", ref: key, error: (error as Error).message.slice(0, 200) }));
    }
  }
  return released;
}

/**
 * What he still owes on his pending negative payouts, less what he paid on them since. Owner 2026-12-29 (fault 6,
 * debtModel.driverOwesNetting): every one, also of a period after `before` (kept for the callers; no longer a filter).
 */
export async function olderOwes(ex: Executor, driverId: string, currency: string, _before?: Date): Promise<number> {
  const row = await ex
    .selectFrom("payouts as p")
    .select(sql<string>`coalesce(sum(p.amount_minor + ${PAID_AFTER_PAYOUT}), 0)`.as("sum"))
    .where("p.driver_id", "=", driverId)
    .where("p.currency", "=", currency)
    .where("p.amount_minor", "<", "0")
    .where("p.status", "in", ["pending", "pending_approval"])
    .executeTakeFirst();
  return Math.max(0, -Number(row?.sum ?? 0));
}

/** The transfer run: every driver with an active account and a pending payout. */
/**
 * The weekly driver transfers on their own (admin / tests). Takes the card job's run lock (cardOps.ts withRunLock), so
 * it never runs beside a card job run or another transferRun: 0 when the lock is taken. The card job calls
 * transferRunLocked, inside the lock it already holds.
 */
export async function transferRun(db: Db, now: Date, limit = 50): Promise<number> {
  let sent = 0;
  await withRunLock(db, CARD_JOB_LOCK, async () => {
    sent = await transferRunLocked(db, now, limit);
  });
  return sent;
}

/**
 * How many payouts one question asks the stop rule about. The rule is some thirty sub-questions per payout, so a question
 * over every payout is estimated so high that the database compiles it at run time (seconds to minutes) before it reads a
 * row. By batch the estimate stays the same however many payouts wait (test/payments/payout_job_many.test.ts).
 */
const STOP_BATCH = 100;

/** Of these payouts the ones sendStopSql does NOT stop; any other, also one that is not there, is stopped. */
async function notStopped(db: Db, payoutIds: readonly string[]): Promise<Set<string>> {
  const free = new Set<string>();
  const ids = [...new Set(payoutIds)];
  for (let i = 0; i < ids.length; i += STOP_BATCH) {
    const rows = await db.selectFrom("payouts as p").select("p.payout_id").where("p.payout_id", "in", ids.slice(i, i + STOP_BATCH)).where(sql<boolean>`NOT ${sendStopSql(sql.ref("p.payout_id"))}`).execute();
    for (const r of rows) free.add(r.payout_id);
  }
  return free;
}

type PayablePayout = { payout_id: string; driver_id: string; account_id: string; zone_id: string | null; currency: string; amount_minor: string; period_start: Date; stopped: boolean };

/**
 * The payouts a transfer run may work on: pending, above 0, not transferred yet, of a driver with an active account, no
 * manual hold and no bank change pause (driverPayable's rule); each driver's in the order the run sends them
 * (pendingPayouts). The cheap conditions are asked first, in one question; the stop rule only for what is left.
 */
async function payablePayouts(db: Db, now: Date): Promise<PayablePayout[]> {
  const rows = await db
    .selectFrom("driver_payout_accounts as a")
    .innerJoin("payouts as p", "p.driver_id", "a.driver_id")
    .innerJoin("drivers as d", "d.driver_id", "a.driver_id")
    .select(["p.payout_id", "p.driver_id", "a.account_id", "p.zone_id", "p.currency", "p.amount_minor", "p.period_start", maybeSentSql(sql`'card_payout:' || p.payout_id`).as("maybe_sent")])
    .where("a.status", "=", "active")
    .where("p.status", "=", "pending")
    .where("p.amount_minor", ">", "0")
    .where("d.payout_hold_at", "is", null)
    .where(noBankHoldSql(sql.ref("a.driver_id"), now))
    .where(({ not, exists, selectFrom }) => not(exists(selectFrom("card_transfers").select("card_transfers.payout_id").whereRef("card_transfers.payout_id", "=", "p.payout_id"))))
    .orderBy("p.driver_id")
    .orderBy("p.period_start")
    .execute();
  const free = await notStopped(db, rows.map((r) => r.payout_id));
  // Company stop, or the zone's bank payouts switch off: the payout is in the run only for a transfer that may already be at Stripe (to record it).
  return rows.flatMap(({ maybe_sent, ...r }) => (free.has(r.payout_id) || maybe_sent ? [{ ...r, stopped: !free.has(r.payout_id) }] : []));
}

/**
 * The owner, 25 Dec 2026 (contract.json#bankPayouts.waitingSum): what the switch, or the driver's bank not being approved,
 * holds back of one driver's pending payouts (the oldest first): the amounts the run would send (planOf), each payout by its
 * own zone. One Stripe already made is sent.
 */
async function heldBack(ex: Executor, payouts: Awaited<ReturnType<typeof pendingPayouts>>, accountId: string, now: Date): Promise<number> {
  let sum = 0;
  let netted = 0;
  for (const p of payouts) {
    const { plan, sent } = await planOf(ex, { payoutId: p.payout_id, driverId: p.driver_id, zoneId: p.zone_id, currency: p.currency, accountId, gross: Number(p.amount_minor), periodStart: p.period_start }, now, netted);
    netted += plan.netted;
    if ((!p.job_pays || p.bank_waits) && !sent) sum += plan.amount;
  }
  return sum;
}

/** M22: the sum the run would really send of these payouts of ONE currency: the plans themselves (planOf), added up. */
async function plannedOf(db: Db, rows: readonly PayablePayout[], now: Date): Promise<number> {
  let sum = 0;
  let driverId = "";
  let netted = 0;
  for (const r of rows) {
    if (r.driver_id !== driverId) [driverId, netted] = [r.driver_id, 0];
    const { plan, sent } = await planOf(db, { payoutId: r.payout_id, driverId, zoneId: r.zone_id, currency: r.currency, accountId: r.account_id, gross: Number(r.amount_minor), periodStart: r.period_start }, now, netted);
    netted += plan.netted;
    // A stopped payout is only recorded, never sent; one Stripe already made has left the balance.
    if (!r.stopped && !sent) sum += plan.amount;
  }
  return sum;
}

/** transferRun's work; the caller holds CARD_JOB_LOCK. */
export async function transferRunLocked(db: Db, now: Date, limit = 50): Promise<number> {
  const card = cardFlows();
  if (!card) return 0;
  // Fable security 10: the platform balance must cover the planned transfers of each currency; if not, an alert for the
  // admin and that currency waits for the next run (never a half run).
  const short = new Set<string>();
  const all = await payablePayouts(db, now);
  for (const currency of new Set(all.map((r) => r.currency))) {
    const rows = all.filter((r) => r.currency === currency);
    const available = await card.availableBalance(currency);
    // A transfer is never above its payout, so a balance that covers the full payouts covers the plans: nothing to work out.
    if (available >= rows.reduce((sum, r) => sum + (r.stopped ? 0 : Number(r.amount_minor)), 0)) continue;
    const planned = await plannedOf(db, rows, now);
    if (available < planned) {
      short.add(currency);
      await alertOnce(db, `low_balance:${currency}:${now.toISOString().slice(0, 10)}`, { title: "Stripe balance is below the planned driver card payouts", detail: `${currency}: available ${available}, planned ${planned}` }, now);
    }
  }
  // M23: only drivers who can be paid now take a place (no hold, no bank change pause, no currency that waits), the oldest
  // pending payout first; the claim checks the holds again under the driver's lock.
  const payoutIds = all.filter((r) => !short.has(r.currency)).map((r) => r.payout_id);
  const drivers = await db
    .selectFrom("payouts as p")
    .select("p.driver_id")
    .where(sql<boolean>`p.payout_id = ANY(${payoutIds}::text[])`)
    .where("p.status", "=", "pending")
    .where(notBackedOff(sql<string>`'driver:' || p.driver_id`, now))
    .groupBy("p.driver_id")
    .orderBy(sql`min(p.period_start)`)
    .orderBy("p.driver_id")
    .limit(limit)
    .execute();
  let sent = 0;
  for (const d of drivers) {
    try {
      sent += await transferDriver(db, card, d.driver_id, now, short);
      await noteSuccess(db, `driver:${d.driver_id}`, now);
    } catch (error) {
      await noteFailure(db, `driver:${d.driver_id}`, error, now).catch(() => 0);
      console.warn(JSON.stringify({ msg: "card transfer: driver failed; the next run tries again", ref: d.driver_id, error: (error as Error).message.slice(0, 200) }));
    }
  }
  await companyStopAlerts(db, now);
  return sent;
}
