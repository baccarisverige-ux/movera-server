import { sql } from "kysely";
import { contract } from "../contract/contract.js";
import { liveDocument } from "../config/service.js";
import type { Db, Executor } from "../db/db.js";
import { notify } from "../notifications/service.js";
import { noticeLanguage } from "../notifications/noticeLanguage.js";
import { moneyText } from "../rules/money.js";
import { queueRefundOn } from "./cardRefund.js";
import { notBackedOff, plannedOp, stripeOnce, type OpAnswer, type OpRow } from "./cardOps.js";
import { CardDeclined, type CardIntent, type StripeCardApi } from "./stripe.js";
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
export async function chargeDebtTry(db: Db, card: StripeCardApi, debt: DebtRow, now: Date, customerOf?: (riderId: string) => Promise<string>): Promise<{ key: string; k: number; op: OpRow }> {
  const k = await triesBefore(db, debt);
  const key = keyOf(debt.debt_id, k);
  const planned = await plannedOp(db, key);
  const customerId = planned ? "" : customerOf ? await customerOf(debt.rider_id) : await defaultCustomer(db, card, debt.rider_id, now);
  const payload = { amountMinor: Number(debt.amount_minor), currency: debt.currency, customerId, paymentMethodId: debt.payment_method_id!, metadata: { purpose: "ride_debt", debtId: debt.debt_id } };
  const op = await stripeOnce<typeof payload>(
    db,
    { key, kind: "charge", ref: debt.debt_id, payload },
    now,
    async (p, stripeKey) => {
      try {
        return answerOf(await card.charge({ ...p, metadata: { ...p.metadata, op: key }, idempotencyKey: stripeKey }));
      } catch (e) {
        // debtWallet.hardStop: the decline is an answer (with its codes), never an outage.
        if (e instanceof CardDeclined) return { id: "", ok: false, result: { declineCode: e.declineCode, adviceCode: e.adviceCode ?? null } };
        throw e;
      }
    },
    async () => {
      const found = await card.findIntentByOp(key);
      return found ? answerOf(found) : null;
    },
  );
  return { key, k, op };
}
const answerOf = (i: CardIntent | { id: string; status: string }): OpAnswer => ({ id: i.id, ok: i.status === "succeeded", result: {} });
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
export async function recordDebtTry(db: Db, debtId: string, kind: "daily" | "next_ride" | "pay_now", k: number, key: string, op: OpRow, now: Date): Promise<"paid" | "declined" | "skipped"> {
  if (op.status === "pending") return "skipped";
  const out = await db.transaction().execute(async (trx) => {
    const d = await trx.selectFrom("rider_card_debts as d").leftJoin("trips as t", "t.trip_id", "d.trip_id").select(["d.debt_id", "d.rider_id", "d.trip_id", "d.status", "d.amount_minor", "d.currency", "d.payment_method_id", "d.retries", "t.zone_id", "t.ended_at", "d.created_at"]).where("d.debt_id", "=", debtId).forUpdate("d").executeTakeFirstOrThrow();
    const declineCode = typeof op.result["declineCode"] === "string" ? op.result["declineCode"] : op.status === "declined" ? "card_declined" : null;
    const adviceCode = typeof op.result["adviceCode"] === "string" ? op.result["adviceCode"] : null;
    const result = op.status === "done" ? "paid" : declineCode !== null && OFF.has(declineCode) ? "action_required" : "declined";
    const inserted = await trx
      .insertInto("rider_card_debt_tries")
      .values({ debt_id: debtId, n: k + 1, kind, payment_method_id: d.payment_method_id, off_session: kind !== "pay_now", result, decline_code: op.status === "done" ? null : declineCode, advice_code: op.status === "done" ? null : adviceCode, op_key: key, at: now })
      .onConflict((oc) => oc.doNothing())
      .returning("n")
      .executeTakeFirst();
    if (!inserted) return { state: "skipped" as const };
    const settings = await retrySettingsOfZone(trx, d.zone_id ?? null);
    const owedNow = d.status === "open" || d.status === "next_payment" ? Number(d.amount_minor) : 0;
    if (op.status === "done") {
      const charged = (await plannedOp(trx, key))?.amountMinor ?? Number(d.amount_minor);
      if (owedNow > 0) await trx.updateTable("rider_card_debts").set({ status: "paid", paid_at: now, paid_by: kind === "daily" ? "retry" : kind, next_retry_at: null, paid_intent_id: op.stripeId, last_try_at: now, last_decline_code: null }).where("debt_id", "=", debtId).execute();
      else await trx.updateTable("rider_card_debts").set({ last_try_at: now }).where("debt_id", "=", debtId).execute();
      if (charged > owedNow && op.stripeId) await queueRefundOn(trx, d.trip_id, op.stripeId, charged - owedNow, now);
      return { state: "paid" as const, d, amount: charged, notice: owedNow > 0 ? "paid" : null };
    }
    const after = afterTry({ before: { status: d.status, tries: k }, paymentMethodId: d.payment_method_id ?? "", result: "declined", declineCode, adviceCode, maxTries: settings.maxTries });
    const keep = d.status === "open" || d.status === "next_payment";
    await trx
      .updateTable("rider_card_debts")
      .set({ last_try_at: now, last_decline_code: declineCode, ...(keep ? { status: after.status as "open" | "next_payment", stop_reason: after.stopReason, next_retry_at: null } : {}) })
      .where("debt_id", "=", debtId)
      .execute();
    const notice = after.stoppedPaymentMethodIds.length > 0 ? "tryStopped" : after.offSessionStoppedPaymentMethodIds.length > 0 ? "tryNeedsYou" : "tryFailed";
    return { state: "declined" as const, d, amount: Number(d.amount_minor), notice };
  });
  if (out.state === "skipped") return "skipped";
  if (out.notice) await noticeTry(db, out.d, out.notice as NoticeKey, out.amount, now);
  return out.state;
}

type NoticeKey = "paid" | "tryFailed" | "tryStopped" | "tryNeedsYou";
const NOTICE_KIND: Record<NoticeKey, string> = { paid: "card_debt_paid", tryFailed: "card_debt_try_failed", tryStopped: "card_debt_try_stopped", tryNeedsYou: "card_debt_try_needs_you" };
/** debtWallet.notices: one per try, in the rider's language, opening the Wallet. */
async function noticeTry(db: Db, d: { rider_id: string; trip_id: string; currency: string; payment_method_id: string | null; zone_id: string | null; ended_at: Date | null; created_at: Date }, key: NoticeKey, amountMinor: number, now: Date): Promise<void> {
  const lang = await noticeLanguage(db, { actor: "rider", id: d.rider_id }, d.zone_id);
  const last4 = d.payment_method_id ? ((await db.selectFrom("rider_cards").select("last4").where("payment_method_id", "=", d.payment_method_id).executeTakeFirst())?.last4 ?? "") : "";
  const body = D.texts[key]![lang].replace("{amount}", moneyText({ amountMinor, currency: d.currency })).replace("{date}", (d.ended_at ?? d.created_at).toISOString().slice(0, 10)).replace("{last4}", last4);
  await notify(db, { audience: "rider", subjectId: d.rider_id, kind: NOTICE_KIND[key], title: "Movera", body, deepLink: "movera-rider://wallet", tripId: d.trip_id, data: { tripId: d.trip_id } }, now);
}

/** One daily try of one debt: resume a try already in the outbox, else check the rules and try. True when recorded. */
export async function dailyTry(db: Db, card: StripeCardApi, debt: DebtRow, now: Date): Promise<boolean> {
  const k = await triesBefore(db, debt);
  const inFlight = await plannedOp(db, keyOf(debt.debt_id, k));
  if (!inFlight) {
    if (liveClaim(debt.paid_by, now) || !debt.payment_method_id) return false;
    const zone = (await db.selectFrom("trips").select("zone_id").where("trip_id", "=", debt.trip_id).executeTakeFirst())?.zone_id ?? null;
    const settings = await retrySettingsOfZone(db, zone);
    const rows = await db.selectFrom("rider_card_debt_tries").select(["payment_method_id", "off_session", "result", "decline_code", "advice_code", "at"]).where("debt_id", "=", debt.debt_id).execute();
    const stopped = stoppedCards(rows);
    const since = (now.getTime() - (debt.last_try_at ?? debt.created_at).getTime()) / HOUR_MS;
    const rule = mayTry({ kind: "daily", debt: { status: debt.status, tries: k, stoppedPaymentMethodIds: stopped.hard, offSessionStoppedPaymentMethodIds: stopped.offSession }, hoursSinceLastTry: since, method: "card", paymentMethodId: debt.payment_method_id, settings, cardOffSessionTries: guardCounts(rows, debt.payment_method_id, now) });
    if (!rule.ok) return false;
  }
  const { key, k: k2, op } = await chargeDebtTry(db, card, debt, now);
  return (await recordDebtTry(db, debt.debt_id, "daily", k2, key, op, now)) !== "skipped";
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
  const tried = await each(db, now, due, (d) => d.debt_id, (d) => dailyTry(db, card, d as DebtRow, now));
  // A try already in the outbox but not recorded, whatever the debt's status now (Movera credit, a refund or an admin
  // paid / waived / disputed it meanwhile): it is finished and recorded, so a charge Stripe made is never lost and what
  // it took above the debt goes back to the card. Keys below the old retries count were recorded by the old model.
  const open = await db
    .selectFrom("card_ops as o")
    .innerJoin("rider_card_debts as d", "d.debt_id", "o.ref_id")
    .select(["d.debt_id", "d.rider_id", "d.trip_id", "d.currency", "d.amount_minor", "d.payment_method_id", "d.retries", "d.status", "d.created_at", "d.last_try_at", "d.paid_by", "o.op_key"])
    .where("o.kind", "=", "charge")
    .where("o.op_key", "like", "card_debt:%")
    .where("o.op_key", "not like", "%:next:%")
    .where(sql<boolean>`split_part(o.op_key, ':', 3) ~ '^[0-9]+$' AND split_part(o.op_key, ':', 3)::int >= d.retries`)
    .where(({ not, exists, selectFrom }) => not(exists(selectFrom("rider_card_debt_tries as r").select("r.n").whereRef("r.op_key", "=", "o.op_key"))))
    .where(notBackedOff(sql<string>`d.debt_id`, now))
    .limit(limit)
    .execute();
  return tried + (await each(db, now, open, (d) => d.debt_id, (d) => finishTry(db, card, d as DebtRow & { op_key: string }, now)));
}

/** Finishes one try left in the outbox (its stored payload, its own key) and records it. */
async function finishTry(db: Db, card: StripeCardApi, debt: DebtRow & { op_key: string }, now: Date): Promise<boolean> {
  const k = Number(debt.op_key.split(":")[2]);
  if (k !== (await triesBefore(db, debt))) return false; // not the next try of this debt (recorded meanwhile)
  const { key, op } = await chargeDebtTry(db, card, debt, now);
  return (await recordDebtTry(db, debt.debt_id, "daily", k, key, op, now)) !== "skipped";
}
