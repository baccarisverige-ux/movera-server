import { sql } from "kysely";
import { audit } from "../admin/audit.js";
import { contract } from "../contract/contract.js";
import { liveDocument } from "../config/service.js";
import type { Db, Executor } from "../db/db.js";
import { notify } from "../notifications/service.js";
import { noticeLanguage } from "../notifications/noticeLanguage.js";
import { noticeTexts } from "../notifications/noticeTexts.js";
import { moneyText } from "../rules/money.js";
import { alertOnce } from "./cardEvents.js";
import { queueRefundOn } from "./cardRefund.js";
import { LEASE_MS, notBackedOff, plannedOp, stripeOnce, type OpAnswer, type OpRow } from "./cardOps.js";
import { CardDeclined, type StripeCardApi } from "./stripe.js";
import { tripWalletOffSessionAllowed, WALLET_TYPES } from "./walletAgreement.js";
import "./cardSchema.js";

/**
 * v0.18.228 (contract.json#debtWallet.dailyRetry / tries / hardStop / networkGuard / notices; owner 2026-12-15 +
 * W1-W3): the daily try of a card debt. Replaces the 1 h / 24 h / 72 h retries (rideCard.ts retryDebt, kept unused).
 *
 * One try, crash-safe and never twice:
 *   1. the key is card_debt:<debtId>:<k>, k = the tries made before it (old retries + rows): the v0.18.223 keys, so an
 *      old retry still in the outbox at the switch is finished under its own key;
 *   2. the off-session charge goes through the outbox (stripeOnce): the FIRST stored payload (amount at claim time) is
 *      the only one ever sent under that key; a second server copy gets OpBusy (backed off by the job); a Stripe /
 *      network error leaves the op pending and is NOT a try (no row; the next run resends the same key);
 *   3. the try is recorded under the debt row lock: the rider_card_debt_tries row (PRIMARY KEY (debt_id, n), UNIQUE
 *      op_key) is inserted ON CONFLICT DO NOTHING; only the run that inserted it changes the debt. A run that died
 *      after the charge finds the op done on its rerun (same k: no row yet) and records it then.
 * So a try is counted only when Stripe answered (a row), and a charge Stripe made is never lost (the op row stays until
 * it is recorded).
 */
type Lang = "sv" | "fr" | "en";
type DW = {
  hardStopDeclineCodes: string[]; hardStopAdviceCodes: string[]; offSessionStopDeclineCodes: string[];
  settingsDefaults: { enabled: boolean; triesPerDay: number; triesPerDayMax: number; maxTries: number; maxTriesMax: number };
  texts: Record<string, Record<Lang, string>>;
};
const D = (contract as unknown as { debtWallet: DW }).debtWallet;
const HARD = new Set(D.hardStopDeclineCodes);
const ADVICE = new Set(D.hardStopAdviceCodes);
const OFF = new Set(D.offSessionStopDeclineCodes);
const HOUR_MS = 3_600_000;
const CARD_METHODS = ["card", "apple_pay", "google_pay"];
/** debtWallet.networkGuard: off-session tries of one card for one debt. */
export const GUARD = { per30Days: 14, per24Hours: 9 } as const;

export type RetrySettings = { enabled: boolean; triesPerDay: number; maxTries: number };

/** RiderAppConfig.cardDebtRetry of a zone (debtWallet.settings): a missing or out-of-range value is the default. */
export function retrySettingsOf(doc: unknown): RetrySettings {
  const raw = ((doc as { cardDebtRetry?: Record<string, unknown> } | null | undefined)?.cardDebtRetry ?? {}) as Record<string, unknown>;
  const int = (v: unknown, min: number, max: number, dflt: number) => (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : dflt);
  const d = D.settingsDefaults;
  return { enabled: typeof raw["enabled"] === "boolean" ? raw["enabled"] : d.enabled, triesPerDay: int(raw["triesPerDay"], 1, d.triesPerDayMax, d.triesPerDay), maxTries: int(raw["maxTries"], 1, d.maxTriesMax, d.maxTries) };
}
export async function retrySettingsOfZone(ex: Executor, zoneId: string | null): Promise<RetrySettings> {
  return retrySettingsOf(zoneId ? (await liveDocument(ex, "rider_app_config", zoneId))?.document : null);
}

/** The pure try rule (contracts fixtures/card_debt_wallet.json mayTry, one to one). */
export type MayTryInput = {
  kind: "daily" | "next_ride" | "pay_now";
  debt: { status: string; tries: number; stoppedPaymentMethodIds: string[]; offSessionStoppedPaymentMethodIds?: string[] };
  hoursSinceLastTry: number;
  method: string | null;
  paymentMethodId: string | null;
  settings: RetrySettings;
  cardOffSessionTries?: { last30Days: number; last24Hours: number };
};
export function mayTry(x: MayTryInput): { ok: boolean; reason: string } {
  const d = x.debt;
  if (d.status !== "open" && d.status !== "next_payment") return { ok: false, reason: `status_${d.status}` };
  if (x.paymentMethodId !== null && d.stoppedPaymentMethodIds.includes(x.paymentMethodId)) return { ok: false, reason: "card_stopped" };
  if (x.kind === "pay_now") return { ok: true, reason: "pay_now" };
  if (x.paymentMethodId === null) return { ok: false, reason: "no_card" };
  if ((d.offSessionStoppedPaymentMethodIds ?? []).includes(x.paymentMethodId)) return { ok: false, reason: "needs_rider" };
  const g = x.cardOffSessionTries ?? { last30Days: 0, last24Hours: 0 };
  if (g.last30Days >= GUARD.per30Days || g.last24Hours >= GUARD.per24Hours) return { ok: false, reason: "network_guard" };
  if (x.kind === "next_ride") return CARD_METHODS.includes(x.method ?? "") ? { ok: true, reason: "next_ride" } : { ok: false, reason: "not_in_app" };
  if (!x.settings.enabled) return { ok: false, reason: "switched_off" };
  if (d.status !== "open") return { ok: false, reason: "daily_done" };
  if (d.tries >= x.settings.maxTries) return { ok: false, reason: "max_tries" };
  if (x.hoursSinceLastTry < 24 / x.settings.triesPerDay) return { ok: false, reason: "not_due" };
  return { ok: true, reason: "daily" };
}

/** What one try does to the debt (contracts fixtures/card_debt_wallet.json afterTry, one to one). */
export type AfterTryInput = { before: { status: string; tries: number }; paymentMethodId: string; result: "paid" | "declined"; declineCode: string | null; adviceCode: string | null; maxTries: number };
export function afterTry(x: AfterTryInput) {
  const tries = x.before.tries + 1;
  const none: string[] = [];
  if (x.result === "paid") return { status: "paid", tries, stopReason: null, stoppedPaymentMethodIds: none, offSessionStoppedPaymentMethodIds: none };
  const hard = x.adviceCode !== null && ADVICE.has(x.adviceCode) ? x.adviceCode : x.declineCode !== null && HARD.has(x.declineCode) ? x.declineCode : null;
  if (hard) return { status: "next_payment", tries, stopReason: hard, stoppedPaymentMethodIds: [x.paymentMethodId], offSessionStoppedPaymentMethodIds: none };
  if (x.declineCode !== null && OFF.has(x.declineCode)) return { status: "next_payment", tries, stopReason: x.declineCode, stoppedPaymentMethodIds: none, offSessionStoppedPaymentMethodIds: [x.paymentMethodId] };
  if (tries >= x.maxTries) return { status: "next_payment", tries, stopReason: "max_tries", stoppedPaymentMethodIds: none, offSessionStoppedPaymentMethodIds: none };
  return { status: x.before.status, tries, stopReason: null, stoppedPaymentMethodIds: none, offSessionStoppedPaymentMethodIds: none };
}

type TryRow = { payment_method_id: string | null; off_session: boolean; result: string; decline_code: string | null; advice_code: string | null; at: Date };
/** The cards stopped for a debt, derived from its tries (no extra columns): hard stop / off-session stop. */
export function stoppedCards(rows: readonly TryRow[]): { hard: string[]; offSession: string[] } {
  const hard = new Set<string>();
  const off = new Set<string>();
  for (const r of rows) {
    if (r.result === "paid" || !r.payment_method_id) continue;
    if ((r.advice_code && ADVICE.has(r.advice_code)) || (r.decline_code && HARD.has(r.decline_code))) hard.add(r.payment_method_id);
    else if (r.decline_code && OFF.has(r.decline_code)) off.add(r.payment_method_id);
  }
  return { hard: [...hard], offSession: [...off] };
}
/**
 * v0.18.316 (contract.json#debtWallet.newCard; owner 2026-12-25): the card the ONE daily try of a debt goes to: the newest
 * saved card the rider added after the debt, else the ride's own card; never a stopped one. `own` is null for an Apple Pay /
 * Google Pay ride (a wallet is never tried). Null = no daily try. Pure (contracts fixtures/card_debt_wallet.json newCard).
 */
export function dailyCardOf(x: { tries: number; maxTries: number; own: string | null; added: readonly string[]; stopped: readonly string[] }): string | null {
  if (x.tries >= x.maxTries) return null;
  return [...x.added, x.own].find((pm): pm is string => pm !== null && !x.stopped.includes(pm)) ?? null;
}
type CardOfDebt = { debt_id: string; trip_id: string; payment_method_id: string | null };
/** For each debt: the ride's own card (null for a wallet) and the saved cards added after it, newest first, without a card stopped for it (also the same card saved again: Stripe gives it a new id). */
export async function dailyCandidates(ex: Executor, debts: readonly CardOfDebt[]): Promise<Map<string, { own: string | null; added: string[] }>> {
  const out = new Map<string, { own: string | null; added: string[] }>();
  if (debts.length === 0) return out;
  const cards = (
    await sql<{ debt_id: string; payment_method_id: string }>`
      SELECT d.debt_id, c.payment_method_id FROM rider_card_debts d JOIN rider_cards c ON c.rider_id = d.rider_id
      WHERE d.debt_id IN (${sql.join(debts.map((d) => d.debt_id))}) AND c.removed_at IS NULL AND coalesce(c.consent_at, c.created_at) > d.created_at
        AND c.payment_method_id IS DISTINCT FROM d.payment_method_id
        AND NOT EXISTS (SELECT 1 FROM rider_card_debt_tries t JOIN rider_cards s ON s.payment_method_id = t.payment_method_id AND s.rider_id = d.rider_id
          WHERE t.debt_id = d.debt_id AND t.result <> 'paid' AND (t.advice_code IN (${sql.join([...ADVICE])}) OR t.decline_code IN (${sql.join([...HARD, ...OFF])}))
            AND s.brand = c.brand AND s.last4 = c.last4 AND s.exp_month IS NOT DISTINCT FROM c.exp_month AND s.exp_year IS NOT DISTINCT FROM c.exp_year)
      ORDER BY coalesce(c.consent_at, c.created_at) DESC, c.payment_method_id`.execute(ex)
  ).rows;
  for (const d of debts) out.set(d.debt_id, { own: (await tripWalletOffSessionAllowed(ex, d.trip_id)) ? d.payment_method_id : null, added: cards.filter((c) => c.debt_id === d.debt_id).map((c) => c.payment_method_id) });
  return out;
}
/** dailyCardOf of one debt with its recorded tries. */
export async function dailyCard(ex: Executor, debt: CardOfDebt & { retries: number }, rows: readonly TryRow[], maxTries: number): Promise<string | null> {
  const stopped = stoppedCards(rows);
  return dailyCardOf({ tries: debt.retries + rows.length, maxTries, ...(await dailyCandidates(ex, [debt])).get(debt.debt_id)!, stopped: [...stopped.hard, ...stopped.offSession] });
}
/**
 * After the rider added a saved card (cardRoutes.ts): a debt whose daily tries had stopped before the limit is open again
 * when a card added after it can be tried. After she removed one: an open debt without any card to try waits for her (next
 * ride, Pay now). Each debt under its own row lock; a disputed, paid or finished one is never touched.
 */
export async function savedCardsChanged(db: Db, riderId: string, change: "added" | "removed"): Promise<void> {
  const from = change === "added" ? "next_payment" : "open";
  const debts = await db.selectFrom("rider_card_debts").select("debt_id").where("rider_id", "=", riderId).where("status", "=", from).where("payment_method_id", "is not", null).orderBy("debt_id").execute();
  await settleStatus(db, debts, change);
}
async function settleStatus(db: Db, debts: readonly { debt_id: string }[], change: "added" | "removed"): Promise<void> {
  const from = change === "added" ? "next_payment" : "open";
  for (const { debt_id } of debts) {
    await db.transaction().execute(async (trx) => {
      const d = await trx.selectFrom("rider_card_debts").select(["debt_id", "trip_id", "payment_method_id", "retries"]).where("debt_id", "=", debt_id).where("status", "=", from).forUpdate().executeTakeFirst();
      if (!d) return;
      const rows = await trx.selectFrom("rider_card_debt_tries").select(["payment_method_id", "off_session", "result", "decline_code", "advice_code", "at"]).where("debt_id", "=", debt_id).execute();
      const zone = (await trx.selectFrom("trips").select("zone_id").where("trip_id", "=", d.trip_id).executeTakeFirst())?.zone_id ?? null;
      const pm = await dailyCard(trx, d, rows, (await retrySettingsOfZone(trx, zone)).maxTries);
      const set = change === "removed" ? (pm === null ? ({ status: "next_payment" } as const) : null) : pm !== null && pm !== d.payment_method_id ? ({ status: "open", stop_reason: null } as const) : null;
      if (set) await trx.updateTable("rider_card_debts").set(set).where("debt_id", "=", debt_id).execute();
    });
  }
}
/**
 * cardPayments.walletNeverAutomatic: the debt of an Apple Pay / Google Pay ride waits for the rider. One made before that
 * rule is still open, and the app would promise a try tomorrow (debtWallet.stateTexts): it waits too, unless a card she
 * saved after it is tried. A debt with a charge still out, or claimed now, is left to the next run. Asks Stripe nothing.
 */
async function openWalletDebtsWait(db: Db, now: Date): Promise<void> {
  const debts = await db
    .selectFrom("rider_card_debts as d")
    .innerJoin("trips as t", "t.trip_id", "d.trip_id")
    .select(["d.debt_id", "d.paid_by"])
    .where("d.status", "=", "open")
    .where("t.payment_method", "in", [...WALLET_TYPES])
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM card_ops o WHERE o.ref_id = d.debt_id AND ${isOut})`)
    .orderBy("d.debt_id")
    .execute();
  await settleStatus(db, debts.filter((d) => !liveClaim(d.paid_by, now)), "removed");
}
/** debtWallet.networkGuard counts: off-session tries of this card for this debt. */
export function guardCounts(rows: readonly TryRow[], paymentMethodId: string, now: Date) {
  const mine = rows.filter((r) => r.off_session && r.payment_method_id === paymentMethodId);
  return { last30Days: mine.filter((r) => now.getTime() - r.at.getTime() < 30 * 24 * HOUR_MS).length, last24Hours: mine.filter((r) => now.getTime() - r.at.getTime() < 24 * HOUR_MS).length };
}

/** A next-ride claim on paid_by (claim:<trip>:<until ms>:<keyTrip>) still within its lease. */
export const liveClaim = (paidBy: string | null, now: Date): boolean => {
  if (!paidBy?.startsWith("claim:")) return false;
  return Number(paidBy.split(":")[2] ?? 0) > now.getTime();
};

export type DebtRow = { debt_id: string; rider_id: string; trip_id: string; currency: string; amount_minor: string; payment_method_id: string | null; retries: number; status: string; created_at: Date; last_try_at: Date | null; paid_by: string | null };
const keyOf = (debtId: string, k: number) => `card_debt:${debtId}:${k}`;
const triesBefore = async (ex: Executor, d: Pick<DebtRow, "debt_id" | "retries">) =>
  d.retries + Number((await ex.selectFrom("rider_card_debt_tries").select(sql<number>`count(*)::int`.as("n")).where("debt_id", "=", d.debt_id).executeTakeFirst())?.n ?? 0);

/**
 * Steps 1-2 of a try: the outbox charge under card_debt:<debtId>:<k> (the stored payload wins). A decline is a stored
 * answer with its decline / advice code (an op declined); any other error is thrown and leaves the op pending.
 * Exported so a test can stop a run right after the charge (a crash before the record).
 */
export type TryOptions = { kind?: TryKind; paymentMethodId?: string; key?: string };
export type TryKind = "daily" | "next_ride" | "pay_now";
/** The bank wants the rider (on-session 3-D Secure): not an answer yet, so never a try; the op stays pending. */
export class DebtActionRequired extends Error {
  constructor(readonly paymentIntentId: string) {
    super(`card debt charge ${paymentIntentId} needs the rider's bank check`);
    this.name = "DebtActionRequired";
  }
}
/** The charge is not decided at Stripe yet (processing, or a check that cannot be cancelled now): the op stays waiting. */
export class DebtStillOpen extends Error {
  constructor(readonly paymentIntentId: string) {
    super(`card debt charge ${paymentIntentId} is not decided at Stripe yet`);
    this.name = "DebtStillOpen";
  }
}
/**
 * Fable 2026-12-22: only a DECIDED intent is an answer. succeeded = paid; canceled / requires_payment_method = declined.
 * Anything else could still take the money, so it is never recorded as declined: its id is kept on the op; a Pay now bank
 * check is ended by cleanupPayNowIntents (DebtActionRequired), another open check is cancelled at Stripe first, and one
 * that is processing (or cannot be cancelled) stays waiting (DebtStillOpen).
 */
async function decided(db: Db, card: StripeCardApi, key: string, kind: TryKind, i: { id: string; status: string }): Promise<OpAnswer> {
  const answer = (x: { id: string; status: string }): OpAnswer | null => (x.status === "succeeded" ? { id: x.id, ok: true, result: {} } : x.status === "canceled" || x.status === "requires_payment_method" ? { id: x.id, ok: false, result: {} } : null);
  const now = answer(i);
  if (now) return now;
  await db.updateTable("card_ops").set({ stripe_id: i.id }).where("op_key", "=", key).where("status", "=", "pending").execute();
  if (i.status === "processing") throw new DebtStillOpen(i.id);
  if (kind === "pay_now") throw new DebtActionRequired(i.id);
  await card.cancel(i.id).catch(() => undefined);
  const after = answer(await card.retrieveIntent(i.id));
  if (after) return after;
  throw new DebtStillOpen(i.id);
}
export async function chargeDebtTry(db: Db, card: StripeCardApi, debt: DebtRow, now: Date, opts: TryOptions = {}): Promise<{ key: string; k: number; op: OpRow }> {
  const k = await triesBefore(db, debt);
  const key = opts.key ?? keyOf(debt.debt_id, k);
  const kind = opts.kind ?? "daily";
  const planned = await plannedOp(db, key);
  const customerId = planned ? "" : await defaultCustomer(db, card, debt.rider_id, now);
  // Carry-over a1: the kind, card and session of the try are stored with it, so a run that finishes it after a crash
  // records THAT kind (never "daily" by default).
  const payload = { amountMinor: Number(debt.amount_minor), currency: debt.currency, customerId, paymentMethodId: opts.paymentMethodId ?? debt.payment_method_id!, metadata: { purpose: "ride_debt", debtId: debt.debt_id, riderId: debt.rider_id }, kind, offSession: kind !== "pay_now" };
  const op = await stripeOnce<typeof payload>(
    db,
    { key, kind: "charge", ref: debt.debt_id, payload },
    now,
    async (p, stripeKey) => {
      try {
        // An op that already has Stripe's id (not decided last time): read it, a repeated charge only repeats the old answer.
        const intent = planned?.stripeId ? await card.retrieveIntent(planned.stripeId) : await card.charge({ amountMinor: p.amountMinor, currency: p.currency, customerId: p.customerId, paymentMethodId: p.paymentMethodId, metadata: { ...p.metadata, op: key }, idempotencyKey: stripeKey, offSession: p.offSession !== false });
        return await decided(db, card, key, p.kind ?? kind, intent);
      } catch (e) {
        // debtWallet.hardStop: the decline is an answer (with its codes), never an outage.
        if (e instanceof CardDeclined) return { id: "", ok: false, result: { declineCode: e.declineCode, adviceCode: e.adviceCode ?? null } };
        throw e;
      }
    },
    async () => {
      const found = await card.findIntentByOp(key);
      return found ? decided(db, card, key, (planned?.payload as { kind?: TryKind } | null)?.kind ?? kind, found) : null;
    },
  );
  return { key, k, op };
}
async function defaultCustomer(db: Db, card: StripeCardApi, riderId: string, now: Date): Promise<string> {
  const { customerOf } = await import("./rideCard.js");
  return customerOf(db, card, riderId, now);
}

/**
 * Step 3: the try recorded under the debt row lock, once (the tries row). Paid: the debt is paid (paid_by retry) and
 * what was charged above what is still owed goes back to the card (a refund or Movera credit lowered it meanwhile;
 * the Fable 2 M1 rule of debtCharged). Declined: the try is counted, stop rules applied. Returns the state, or
 * "skipped" when another run recorded this try.
 */
export async function recordDebtTry(db: Db, debtId: string, key: string, op: OpRow, now: Date): Promise<"paid" | "declined" | "skipped"> {
  if (op.status === "pending") return "skipped";
  const stored = (op.payload ?? {}) as { kind?: TryKind; paymentMethodId?: string; offSession?: boolean };
  const kind: TryKind = stored.kind ?? (key.includes(":next:") ? "next_ride" : "daily");
  const out = await db.transaction().execute(async (trx) => {
    const d = await trx.selectFrom("rider_card_debts as d").leftJoin("trips as t", "t.trip_id", "d.trip_id").select(["d.debt_id", "d.rider_id", "d.trip_id", "d.status", "d.amount_minor", "d.currency", "d.payment_method_id", "d.retries", "d.paid_by", "t.zone_id", "t.ended_at", "d.created_at"]).where("d.debt_id", "=", debtId).forUpdate("d").executeTakeFirstOrThrow();
    // The try's number is read under the debt lock (old retries + rows), so whichever path records next gets the next n.
    const k = await triesBefore(trx, d);
    const ownClaim = d.paid_by?.startsWith("claim:") ? { paid_by: null } : {};
    const declineCode = typeof op.result["declineCode"] === "string" ? op.result["declineCode"] : op.status === "declined" ? "card_declined" : null;
    const adviceCode = typeof op.result["adviceCode"] === "string" ? op.result["adviceCode"] : null;
    const result = op.status === "done" ? "paid" : declineCode !== null && OFF.has(declineCode) ? "action_required" : "declined";
    const inserted = await trx
      .insertInto("rider_card_debt_tries")
      .values({ debt_id: debtId, n: k + 1, kind, payment_method_id: stored.paymentMethodId ?? d.payment_method_id, off_session: stored.offSession ?? kind !== "pay_now", result, decline_code: op.status === "done" ? null : declineCode, advice_code: op.status === "done" ? null : adviceCode, op_key: key, at: now })
      .onConflict((oc) => oc.doNothing())
      .returning("n")
      .executeTakeFirst();
    if (!inserted) return { state: "skipped" as const };
    const settings = await retrySettingsOfZone(trx, d.zone_id ?? null);
    // v0.18.230 (debtWallet.erasedRider.lateTry): a try sent before the write-off and answered paid after it still pays
    // the debt (the money is kept, never refunded); written_off_at / written_off_by stay for the record.
    const writtenOff = d.status === "written_off";
    const owedNow = d.status === "open" || d.status === "next_payment" || writtenOff ? Number(d.amount_minor) : 0;
    if (op.status === "done") {
      const charged = (await plannedOp(trx, key))?.amountMinor ?? Number(d.amount_minor);
      if (owedNow > 0) await trx.updateTable("rider_card_debts").set({ status: "paid", paid_at: now, paid_by: kind === "daily" ? "retry" : kind, next_retry_at: null, paid_intent_id: op.stripeId, last_try_at: now, last_decline_code: null }).where("debt_id", "=", debtId).execute();
      else await trx.updateTable("rider_card_debts").set({ last_try_at: now, ...ownClaim }).where("debt_id", "=", debtId).execute();
      if (writtenOff) await audit(trx, { adminId: null, action: "card_debt.paid_after_write_off", targetType: "trip", targetId: d.trip_id, zoneId: d.zone_id ?? null, detail: { debtId, riderId: d.rider_id, amountMinor: Number(d.amount_minor), charged, currency: d.currency, opKey: key }, at: now });
      if (charged > owedNow && op.stripeId) await queueRefundOn(trx, d.trip_id, op.stripeId, charged - owedNow, now);
      return { state: "paid" as const, d, amount: charged, notice: owedNow > 0 ? "paid" : null };
    }
    const after = afterTry({ before: { status: d.status, tries: k }, paymentMethodId: stored.paymentMethodId ?? d.payment_method_id ?? "", result: "declined", declineCode, adviceCode, maxTries: settings.maxTries });
    const keep = d.status === "open" || d.status === "next_payment";
    // v0.18.316 (debtWallet.newCard): the card of this daily try is stopped, but another one can be tried: the daily tries go on with it.
    if (kind === "daily" && d.status === "open" && after.status === "next_payment") {
      const rows = await trx.selectFrom("rider_card_debt_tries").select(["payment_method_id", "off_session", "result", "decline_code", "advice_code", "at"]).where("debt_id", "=", debtId).execute();
      if ((await dailyCard(trx, d, rows, settings.maxTries)) !== null) Object.assign(after, { status: "open", stopReason: null });
    }
    await trx
      .updateTable("rider_card_debts")
      .set({ last_try_at: now, last_decline_code: declineCode, ...ownClaim, ...(keep ? { status: after.status as "open" | "next_payment", stop_reason: after.stopReason, next_retry_at: null } : {}) })
      .where("debt_id", "=", debtId)
      .execute();
    const notice = after.stoppedPaymentMethodIds.length > 0 ? "tryStopped" : after.offSessionStoppedPaymentMethodIds.length > 0 ? "tryNeedsYou" : "tryFailed";
    return { state: "declined" as const, d: { ...d, payment_method_id: stored.paymentMethodId ?? d.payment_method_id }, amount: Number(d.amount_minor), notice };
  });
  if (out.state === "skipped") return "skipped";
  if (out.notice) await noticeTry(db, out.d, out.notice as NoticeKey, out.amount, now);
  return out.state;
}

type NoticeKey = "paid" | "tryFailed" | "tryStopped" | "tryNeedsYou";
const NOTICE_KIND: Record<NoticeKey, string> = { paid: "card_debt_paid", tryFailed: "card_debt_try_failed", tryStopped: "card_debt_try_stopped", tryNeedsYou: "card_debt_try_needs_you" };
/** debtWallet.notices: one per try, in the rider's language, opening the Wallet. */
async function noticeTry(db: Db, d: { rider_id: string; trip_id: string; currency: string; payment_method_id: string | null; zone_id: string | null; ended_at: Date | null; created_at: Date }, key: NoticeKey, amountMinor: number, now: Date): Promise<void> {
  // v0.18.230 (debtWallet.erasedRider.tries): an erased rider gets no notice of any kind (no row, no push, no e-mail).
  if ((await db.selectFrom("riders").select("erased_at").where("rider_id", "=", d.rider_id).executeTakeFirst())?.erased_at) return;
  const lang = await noticeLanguage(db, { actor: "rider", id: d.rider_id }, d.zone_id);
  const last4 = d.payment_method_id ? ((await db.selectFrom("rider_cards").select("last4").where("payment_method_id", "=", d.payment_method_id).executeTakeFirst())?.last4 ?? "") : "";
  const { texts, ...text } = noticeTexts(lang, (l) => ({ title: "Movera", body: D.texts[key]![l].replace("{amount}", moneyText({ amountMinor, currency: d.currency })).replace("{date}", (d.ended_at ?? d.created_at).toISOString().slice(0, 10)).replace("{last4}", last4) }));
  await notify(db, { audience: "rider", subjectId: d.rider_id, kind: NOTICE_KIND[key], ...text, deepLink: "movera-rider://wallet", tripId: d.trip_id, data: { tripId: d.trip_id, texts } }, now);
}

/** The daily job's rule for a NEW try of a debt at `when`: the job (dailyTry) and what the rider is told (nextDailyTries) use this one. */
const dailyRule = (debt: Pick<DebtRow, "status" | "last_try_at" | "created_at">, pm: string | null, tries: number, rows: readonly TryRow[], settings: RetrySettings, when: Date) => {
  const stopped = stoppedCards(rows);
  const since = (when.getTime() - (debt.last_try_at ?? debt.created_at).getTime()) / HOUR_MS;
  return mayTry({ kind: "daily", debt: { status: debt.status, tries, stoppedPaymentMethodIds: stopped.hard, offSessionStoppedPaymentMethodIds: stopped.offSession }, hoursSinceLastTry: since, method: "card", paymentMethodId: pm, settings, ...(pm ? { cardOffSessionTries: guardCounts(rows, pm, when) } : {}) });
};

/**
 * CardDebt.nextRetryAt: when the daily job will really try each debt next, or null when it will not (tries switched off or
 * used up, card stopped or missing, paused, card payments off, another charge of the debt still out at Stripe). A try that
 * got no answer: when the job sends it again. Never in the past.
 */
export type NextTryDebt = Pick<DebtRow, "debt_id" | "trip_id" | "payment_method_id" | "retries" | "status" | "created_at" | "last_try_at" | "paid_by"> & { zone_id: string | null };
export async function nextDailyTries(ex: Executor, debts: readonly NextTryDebt[], now: Date): Promise<Map<string, Date>> {
  const next = new Map<string, Date>();
  const open = debts.filter((d) => d.status === "open" && d.payment_method_id !== null);
  const { cardFlows } = await import("./rideCard.js");
  if (open.length === 0 || cardFlows() === null) return next;
  const ids = open.map((d) => d.debt_id);
  const rows = await ex.selectFrom("rider_card_debt_tries").select(["debt_id", "payment_method_id", "off_session", "result", "decline_code", "advice_code", "at"]).where("debt_id", "in", ids).execute();
  const out = (await sql<{ op_key: string; ref_id: string; payload: { kind?: string } | null }>`SELECT o.op_key, o.ref_id, o.payload FROM card_ops o JOIN rider_card_debts d ON d.debt_id = o.ref_id WHERE ${isOut} AND o.ref_id IN (${sql.join(ids)})`.execute(ex)).rows;
  const waits = new Map((await ex.selectFrom("card_job_failures").select(["ref_id", "next_try_at"]).where("ref_id", "in", ids).execute()).map((f) => [f.ref_id, f.next_try_at.getTime()]));
  const zones = new Map<string | null, RetrySettings>();
  for (const d of open) {
    const settings = zones.get(d.zone_id) ?? (await retrySettingsOfZone(ex, d.zone_id));
    zones.set(d.zone_id, settings);
    const mine = rows.filter((r) => r.debt_id === d.debt_id);
    const k = d.retries + mine.length;
    const soonest = Math.max(now.getTime(), waits.get(d.debt_id) ?? 0);
    const waiting = out.filter((o) => o.ref_id === d.debt_id);
    if (waiting.length > 0) {
      if (waiting.every((o) => o.op_key === keyOf(d.debt_id, k) && (o.payload?.kind ?? "daily") === "daily")) next.set(d.debt_id, new Date(soonest));
      continue;
    }
    const lease = d.paid_by?.startsWith("claim:") ? Number(d.paid_by.split(":")[2] ?? 0) : 0;
    const due = (d.last_try_at ?? d.created_at).getTime() + (24 / settings.triesPerDay) * HOUR_MS;
    const when = new Date(Math.max(due, soonest, lease));
    if (dailyRule(d, await dailyCard(ex, d, mine, settings.maxTries), k, mine, settings, when).ok) next.set(d.debt_id, when);
  }
  return next;
}

/** One daily try of one debt: resume a try already in the outbox, else check the rules and try. True when recorded. */
export async function dailyTry(db: Db, card: StripeCardApi, listed: Pick<DebtRow, "debt_id">, now: Date): Promise<boolean> {
  // The job's list may be older than a try of the next ride or Pay now, a refund or a payment: the debt is read again here,
  // and claimed only when no try came between this reading and the claim (one try a day, contract debtWallet.dailyRetry).
  const debt = await db.selectFrom("rider_card_debts").select(["debt_id", "rider_id", "trip_id", "currency", "amount_minor", "payment_method_id", "retries", "status", "created_at", "last_try_at", "paid_by"]).where("debt_id", "=", listed.debt_id).executeTakeFirst();
  if (!debt) return false;
  const k = await triesBefore(db, debt);
  const inFlight = await plannedOp(db, keyOf(debt.debt_id, k));
  if (inFlight && (inFlight.payload as { kind?: string } | null)?.kind && (inFlight.payload as { kind?: string }).kind !== "daily") return false; // finished by the unrecorded pass with its own kind
  let paymentMethodId = debt.payment_method_id;
  if (!inFlight) {
    if ((liveClaim(debt.paid_by, now) && !debt.paid_by?.endsWith(`:${keyOf(debt.debt_id, k)}`)) || !debt.payment_method_id) return false;
    const zone = (await db.selectFrom("trips").select("zone_id").where("trip_id", "=", debt.trip_id).executeTakeFirst())?.zone_id ?? null;
    const settings = await retrySettingsOfZone(db, zone);
    const rows = await db.selectFrom("rider_card_debt_tries").select(["payment_method_id", "off_session", "result", "decline_code", "advice_code", "at"]).where("debt_id", "=", debt.debt_id).execute();
    // Owner 2026-12-25: never Apple Pay / Google Pay itself; a new card she saved is tried first, then the ride's own card.
    paymentMethodId = await dailyCard(db, debt, rows, settings.maxTries);
    if (!dailyRule(debt, paymentMethodId, k, rows, settings, now).ok) return false;
  }
  const key = keyOf(debt.debt_id, k);
  if (!(await claimDebt(db, debt.debt_id, "daily", key, DEBT_LEASE_MS, now, inFlight ? undefined : { lastTryAt: debt.last_try_at }))) return false;
  const { op } = await chargeDebtTry(db, card, debt, now, { kind: "daily", key, ...(paymentMethodId ? { paymentMethodId } : {}) });
  return (await recordDebtTry(db, debt.debt_id, key, op, now)) !== "skipped";
}

/** One claim for daily, next ride and Pay now (the paid_by lease, the format of the v0.18.223 next-ride claim). */
export const DEBT_LEASE_MS = 10 * 60 * 1000;
export const PAY_NOW_LEASE_MS = 30 * 60 * 1000;
export const claimOf = (kind: TryKind, until: number, key: string) => `claim:${kind}:${until}:${key}`;
/** A charge of a debt that may have taken money: waiting for Stripe's answer, or answered paid and not recorded yet. */
const isOut = sql<boolean>`(o.kind = 'charge' AND o.op_key LIKE 'card_debt:%' AND (o.status = 'pending' OR (o.status = 'done'
      AND NOT EXISTS (SELECT 1 FROM rider_card_debt_tries r WHERE r.op_key = o.op_key)
      AND (split_part(o.op_key, ':', 3) !~ '^[0-9]+$' OR split_part(o.op_key, ':', 3)::int >= d.retries))))`;
const chargeOut = (key: string) => sql`FROM card_ops o JOIN rider_card_debts d ON d.debt_id = o.ref_id WHERE ${isOut} AND o.op_key <> ${key}`;
/** The oldest other charge of the debt that is still out (see claimDebt). */
export async function waitingCharge(db: Executor, debtId: string, key: string): Promise<{ op_key: string; stripe_id: string | null; status: string } | undefined> {
  return (await sql<{ op_key: string; stripe_id: string | null; status: string }>`SELECT o.op_key, o.stripe_id, o.status ${chargeOut(key)} AND o.ref_id = ${debtId} ORDER BY o.created_at LIMIT 1`.execute(db)).rows[0];
}
/**
 * Takes the debt for one try: only an open / next_payment debt that no live claim holds (a dead one, its lease over,
 * is free), or one this same key already holds (a rerun). False = another path is trying it now.
 * Never charged twice (Fable 2026-12-22): a NEW try (no outbox row yet) is refused while another charge of the debt is
 * out (chargeOut), also after its claim ended: Stripe may have taken that money. That charge is finished first, under its
 * own key (finishTry). `seen`: refused also when the debt was tried since the caller read it.
 */
export async function claimDebt(db: Executor, debtId: string, kind: TryKind, key: string, leaseMs: number, now: Date, seen?: { lastTryAt: Date | null }): Promise<boolean> {
  const res = await db
    .updateTable("rider_card_debts")
    .set({ paid_by: claimOf(kind, now.getTime() + leaseMs, key) })
    .where("debt_id", "=", debtId)
    .where("status", "in", ["open", "next_payment"])
    .where((eb) => eb.or([eb("paid_by", "is", null), sql<boolean>`(paid_by LIKE 'claim:%' AND (split_part(paid_by, ':', 3)::bigint <= ${now.getTime()} OR paid_by LIKE ${"%:" + key}))`]))
    .where((eb) => eb.or([sql<boolean>`EXISTS (SELECT 1 FROM card_ops own WHERE own.op_key = ${key})`, sql<boolean>`NOT EXISTS (SELECT 1 ${chargeOut(key)} AND o.ref_id = rider_card_debts.debt_id)`]))
    .$if(seen !== undefined, (q) => q.where(sql<boolean>`date_trunc('milliseconds', last_try_at) IS NOT DISTINCT FROM ${seen?.lastTryAt ?? null}::timestamptz`))
    .executeTakeFirst();
  return Number(res.numUpdatedRows) === 1;
}

/**
 * The daily job's list (cardSweep): open debts with a card, not disputed, not held by a live next-ride claim, oldest try
 * first; each item checks its own rules (zone switch, due time, tries, stops, guard) and an op already in the outbox is
 * always finished.
 */
export async function dailyCardDebtTries(db: Db, card: StripeCardApi, now: Date, limit: number, each: <T>(db: Db, now: Date, items: readonly T[], id: (item: T) => string, work: (item: T) => Promise<boolean>) => Promise<number>): Promise<number> {
  const due = await db
    .selectFrom("rider_card_debts")
    .select(["debt_id", "rider_id", "trip_id", "currency", "amount_minor", "payment_method_id", "retries", "status", "created_at", "last_try_at", "paid_by"])
    .where("status", "=", "open")
    .where("payment_method_id", "is not", null)
    .where(sql<boolean>`coalesce(last_try_at, created_at) <= ${new Date(now.getTime() - 8 * HOUR_MS)}`)
    .where(notBackedOff(sql<string>`rider_card_debts.debt_id`, now))
    .orderBy(sql`coalesce(last_try_at, created_at)`)
    .limit(limit)
    .execute();
  const tried = await each(db, now, due, (d) => d.debt_id, (d) => dailyTry(db, card, d, now));
  // A try already in the outbox but not recorded, whatever the debt's status now (Movera credit, a refund or an admin
  // paid / waived / disputed it meanwhile): it is finished and recorded, so a charge Stripe made is never lost and what
  // it took above the debt goes back to the card. Keys below the old retries count were recorded by the old model.
  const open = await db
    .selectFrom("card_ops as o")
    .innerJoin("rider_card_debts as d", "d.debt_id", "o.ref_id")
    .select(["d.debt_id", "d.rider_id", "d.trip_id", "d.currency", "d.amount_minor", "d.payment_method_id", "d.retries", "d.status", "d.created_at", "d.last_try_at", "d.paid_by", "o.op_key"])
    .where("o.kind", "=", "charge")
    .where("o.op_key", "like", "card_debt:%")
    // Old-model keys below the old retries count were recorded by the old model; an old next-ride key only while its
    // debt is still owed; a Pay now op still pending with Stripe's id waits for its bank check (cleanupPayNowIntents);
    // one WITHOUT an id (the answer was lost) is finished here once its send lease is over, or nobody ever would.
    // Fable 2026-12-22 (one rule for the gate and the job): whatever blocks a new try of an open debt (isOut) is finished
    // here too, also an old-numbered key and one answered paid more than 35 days ago; else that debt would be stuck for ever.
    .where(sql<boolean>`((${isOut} AND d.status IN ('open', 'next_payment')
        AND NOT (split_part(o.op_key, ':', 3) = 'pay' AND o.status = 'pending' AND (o.stripe_id IS NOT NULL OR o.created_at > ${new Date(now.getTime() - LEASE_MS)})))
      OR ((o.status = 'pending' OR o.created_at >= ${new Date(now.getTime() - 35 * 24 * HOUR_MS)}) AND ((split_part(o.op_key, ':', 3) ~ '^[0-9]+$' AND split_part(o.op_key, ':', 3)::int >= d.retries)
      OR (split_part(o.op_key, ':', 3) = 'next' AND d.status IN ('open', 'next_payment'))
      OR (split_part(o.op_key, ':', 3) = 'pay' AND (o.status <> 'pending' OR (o.stripe_id IS NULL AND o.created_at <= ${new Date(now.getTime() - LEASE_MS)})) AND coalesce(o.result->>'abandoned', 'false') <> 'true'))))`)
    // Carry-over a2 (inside the rule above): declined ones only of the last 35 days, anything still pending of any age.
    // A pending op made in this very run (its send just failed) is left to the next run's back-off, never resent at once.
    .where((eb) => eb.or([eb("o.status", "<>", "pending"), eb("o.created_at", "<=", new Date(now.getTime() - 60_000))]))
    .where(({ not, exists, selectFrom }) => not(exists(selectFrom("rider_card_debt_tries as r").select("r.n").whereRef("r.op_key", "=", "o.op_key"))))
    .where(notBackedOff(sql<string>`d.debt_id`, now))
    .limit(limit)
    .execute();
  const finished = await each(db, now, open, (d) => d.debt_id, (d) => finishTry(db, card, d as DebtRow & { op_key: string }, now));
  await openWalletDebtsWait(db, now);
  await stuckCharges(db, now);
  return tried + finished;
}

/** A charge of an open debt still out after this long needs a person: one card alert, closed by itself once it is finished. */
export const STUCK_AFTER_MS = 24 * HOUR_MS;
async function stuckCharges(db: Db, now: Date): Promise<void> {
  const stuck = (await sql<{ op_key: string; debt_id: string; trip_id: string; zone_id: string | null; amount_minor: string; currency: string }>`
    SELECT o.op_key, d.debt_id, d.trip_id, t.zone_id, d.amount_minor, d.currency FROM card_ops o JOIN rider_card_debts d ON d.debt_id = o.ref_id LEFT JOIN trips t ON t.trip_id = d.trip_id
    WHERE ${isOut} AND d.status IN ('open', 'next_payment') AND o.created_at <= ${new Date(now.getTime() - STUCK_AFTER_MS)} ORDER BY o.created_at LIMIT 50`.execute(db)).rows;
  for (const s of stuck) await alertOnce(db, `card_debt_stuck:${s.op_key}`, { zoneId: s.zone_id, tripId: s.trip_id, title: "A card debt charge has had no answer for more than a day: check it in Stripe", detail: `${s.op_key} · ${moneyText({ amountMinor: Number(s.amount_minor), currency: s.currency })}. The debt is not charged again until this is clear.` }, now);
  await sql`UPDATE card_alerts a SET solved_at = ${now}, solved_by = 'system' WHERE a.solved_at IS NULL AND a.alert_key LIKE 'card_debt_stuck:%'
    AND NOT EXISTS (SELECT 1 FROM card_ops o JOIN rider_card_debts d ON d.debt_id = o.ref_id WHERE 'card_debt_stuck:' || o.op_key = a.alert_key AND ${isOut} AND d.status IN ('open', 'next_payment'))`.execute(db);
}

/** Finishes one try left in the outbox (its stored payload, its own key) and records it. */
export async function finishTry(db: Db, card: StripeCardApi, debt: DebtRow & { op_key: string }, now: Date): Promise<boolean> {
  const planned = await plannedOp(db, debt.op_key);
  if (!planned) return false;
  if (planned.status === "pending") {
    const kind = (planned.payload as { kind?: TryKind } | null)?.kind ?? (debt.op_key.includes(":next:") ? "next_ride" : "daily");
    if (!(await claimDebt(db, debt.debt_id, kind, debt.op_key, DEBT_LEASE_MS, now)) && (debt.status === "open" || debt.status === "next_payment")) return false;
    const { op } = await chargeDebtTry(db, card, debt, now, { key: debt.op_key, kind });
    return (await recordDebtTry(db, debt.debt_id, debt.op_key, op, now)) !== "skipped";
  }
  return (await recordDebtTry(db, debt.debt_id, debt.op_key, planned, now)) !== "skipped";
}
