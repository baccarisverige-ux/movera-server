import { sql } from "kysely";
import { contract } from "../contract/contract.js";
import type { Db, Executor, Trx } from "../db/db.js";
import { contractAtLeast } from "../drivers/reminders.js";
import { newId } from "../ids.js";
import { liveDocument } from "../config/service.js";
import { notify } from "../notifications/service.js";
import { noticeLanguage } from "../notifications/noticeLanguage.js";
import { noticeTexts } from "../notifications/noticeTexts.js";
import { lockRiderRow } from "../riders/debt.js";
import { moveWallet, walletBalance } from "../riders/wallet.js";
import { moneyText } from "../rules/money.js";
import "./cardSchema.js";
import { dropSmallDebt } from "./cardDebtSmall.js";
import { plannedDailyTryAt } from "./cardDebtRetry.js";

/**
 * v0.18.228 (contract.json#debtWallet; owner 2026-12-15 + 2026-12-16 Q14, Q15, W3; design D1). A card debt stays in its
 * own ledger (rider_card_debts) and is NEVER written into rider_wallets: so riderDebt(), maxRiderDebt, the wallet
 * floor, outstanding_fee, cashToCollect and Rider.outstanding never see it (Q14, Q15). This file only:
 *   - shows it as a negative Movera wallet balance (GET /wallet) and as Quote.cardDebt, to apps whose
 *     X-Contract-Version is 0.18.228 or later (debtWallet.olderApps);
 *   - lets Movera credit (a REAL wallet balance above 0) pay it down (debtWallet.creditPaysDebt).
 */
export const CARD_DEBT_WALLET_SINCE = "0.18.228";
/** Counted in the shown balance and taken by the next in-app ride; a disputed debt is listed only. */
const COUNTED = ["open", "next_payment"] as const;
const LISTED = ["open", "next_payment", "disputed"] as const;

type Lang = "sv" | "fr" | "en";
type Money = { amountMinor: number; currency: string };
const DW = (contract as unknown as { debtWallet: { settingsDefaults: { maxTries: number; maxTriesMax: number }; texts: Record<string, Record<Lang, string>> } }).debtWallet;

/** contract.json#debtWallet.settings: RiderAppConfig.cardDebtRetry.maxTries of the zone (missing / out of range = default). */
async function maxTriesOf(ex: Executor, zoneId: string | null): Promise<number> {
  const doc = zoneId ? (await liveDocument<{ cardDebtRetry?: { maxTries?: unknown } }>(ex, "rider_app_config", zoneId))?.document : null;
  const v = doc?.cardDebtRetry?.maxTries;
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= DW.settingsDefaults.maxTriesMax ? v : DW.settingsDefaults.maxTries;
}

/** The rider's listed card debts (open, next_payment, disputed) as CardDebt, oldest first; one currency or all. */
export async function cardDebtsOf(ex: Executor, riderId: string, currency?: string, only?: { debtId: string }) {
  let q = ex
    .selectFrom("rider_card_debts as d")
    .leftJoin("trips as t", "t.trip_id", "d.trip_id")
    .leftJoin("rider_cards as c", "c.payment_method_id", "d.payment_method_id")
    .select(["d.debt_id", "d.trip_id", "d.currency", "d.amount_minor", "d.status", "d.created_at", "d.next_retry_at", "d.last_try_at", "d.stop_reason", "d.payment_method_id", "d.retries", "t.zone_id", "c.last4"])
    .select((eb) => [
      eb.selectFrom("rider_card_debt_tries as r").select(sql<number>`count(*)::int`.as("n")).whereRef("r.debt_id", "=", "d.debt_id").as("tries"),
      eb.selectFrom("rider_card_debt_tries as r").select("r.result").whereRef("r.debt_id", "=", "d.debt_id").orderBy("r.n", "desc").limit(1).as("last_result"),
    ])
    .where("d.rider_id", "=", riderId)
    .where((eb) => (only ? eb("d.debt_id", "=", only.debtId) : eb("d.status", "in", [...LISTED])));
  if (currency !== undefined) q = q.where("d.currency", "=", currency);
  const rows = await q.orderBy("d.created_at").orderBy("d.debt_id").execute();
  const out = [];
  for (const r of rows) {
    out.push({
      amount: { amountMinor: Number(r.amount_minor), currency: r.currency },
      tripId: r.trip_id,
      status: r.status,
      createdAt: r.created_at.toISOString(),
      // L-DEBT-NEXT-TRY: the daily try as it really comes (it was the old model's next_retry_at, null on every debt).
      nextRetryAt: (await plannedDailyTryAt(ex, { ...r, retries: Number(r.retries ?? 0) }, r.zone_id ?? null))?.toISOString() ?? null,
      tries: Number(r.tries ?? 0),
      maxTries: await maxTriesOf(ex, r.zone_id ?? null),
      lastTryAt: r.last_try_at ? r.last_try_at.toISOString() : null,
      lastResult: r.last_result ?? null,
      stopReason: r.stop_reason ?? null,
      paymentMethodLast4: r.last4 ?? null,
    });
  }
  return out;
}

const counted = (d: { status: string; amount: Money }) => ((COUNTED as readonly string[]).includes(d.status) ? d.amount.amountMinor : 0);

/**
 * GET /wallet (debtWallet.shownBalance): for an app on 0.18.228 or later, balance / balances are the real balance minus
 * the open + next_payment card debts of that currency, and cardDebt { total, debts[] } is added (a disputed debt is
 * listed, not counted). Any older app (or no X-Contract-Version) gets the wallet exactly as before.
 */
export async function withCardDebtView<W extends { balance: Money; balances: Money[] }>(ex: Executor, riderId: string, wallet: W, contractVersion: unknown): Promise<W> {
  if (!contractAtLeast(contractVersion, CARD_DEBT_WALLET_SINCE)) return wallet;
  const debts = await cardDebtsOf(ex, riderId);
  if (debts.length === 0) return wallet;
  const owed = new Map<string, number>();
  for (const d of debts) owed.set(d.amount.currency, (owed.get(d.amount.currency) ?? 0) + counted(d));
  const real = new Map(wallet.balances.map((b) => [b.currency, b.amountMinor]));
  for (const c of owed.keys()) if (!real.has(c)) real.set(c, 0);
  const balances = [...real.entries()].map(([currency, amountMinor]) => ({ amountMinor: amountMinor - (owed.get(currency) ?? 0), currency })).filter((b) => b.amountMinor !== 0).sort((a, b) => a.currency.localeCompare(b.currency));
  const asked = wallet.balance.currency;
  const here = debts.filter((d) => d.amount.currency === asked);
  const total = here.reduce((s, d) => s + counted(d), 0);
  return {
    ...wallet,
    balance: { amountMinor: wallet.balance.amountMinor - total, currency: asked },
    balances,
    ...(here.length > 0 ? { cardDebt: { total: { amountMinor: total, currency: asked }, debts: here } } : {}),
  };
}

/** Quote.cardDebt (debtWallet.nextRide): the open + next_payment card debts of the quote's currency; {} when none or an older app. */
export async function quoteCardDebt(ex: Executor, riderId: string, currency: string, contractVersion: unknown): Promise<{ cardDebt?: Money }> {
  if (!contractAtLeast(contractVersion, CARD_DEBT_WALLET_SINCE)) return {};
  const row = await ex.selectFrom("rider_card_debts").select(sql<string>`coalesce(sum(amount_minor), 0)`.as("s")).where("rider_id", "=", riderId).where("currency", "=", currency).where("status", "in", [...COUNTED]).executeTakeFirst();
  const sum = Number(row?.s ?? 0);
  return sum > 0 ? { cardDebt: { amountMinor: sum, currency } } : {};
}

/**
 * debtWallet.creditPaysDebt (W3): a real balance above 0 pays the rider's open / next_payment card debts of that currency,
 * oldest first, in THIS transaction. Lock order: the rider row first (lockRiderRow, the existing order), then the wallet
 * row, then the debt rows. A debt claimed by a next-ride charge right now (a live claim:… lease on paid_by) is left alone; the
 * charge's own record step settles it. A dead claim (lease over, a crashed run) does not block it. Idempotent: it reads the balance and the debts again every time, so a rerun pays nothing twice.
 * Not a card try (no rider_card_debt_tries row). Returns what was paid.
 */
export async function creditPaysCardDebt(trx: Trx, riderId: string, currency: string, now: Date): Promise<number> {
  await lockRiderRow(trx, riderId);
  let balance = await walletBalance(trx, riderId, currency, true);
  if (balance <= 0) return 0;
  const debts = await trx
    .selectFrom("rider_card_debts as d")
    .leftJoin("trips as t", "t.trip_id", "d.trip_id")
    .select(["d.debt_id", "d.trip_id", "d.amount_minor", "t.zone_id", "t.ended_at", "d.created_at"])
    .where("d.rider_id", "=", riderId)
    .where("d.currency", "=", currency)
    .where("d.status", "in", [...COUNTED])
    .where((eb) => eb.or([eb("d.paid_by", "is", null), sql<boolean>`(d.paid_by LIKE 'claim:%' AND split_part(d.paid_by, ':', 3)::bigint <= ${now.getTime()})`]))
    .orderBy("d.created_at")
    .orderBy("d.debt_id")
    .forUpdate("d")
    .execute();
  let paid = 0;
  for (const d of debts) {
    if (balance <= 0) break;
    const owed = Number(d.amount_minor);
    const take = Math.min(balance, owed);
    if (take <= 0) continue;
    await moveWallet(trx, riderId, currency, -take, now);
    await trx.insertInto("wallet_entries").values({ entry_id: newId("wlt", now.getTime()), rider_id: riderId, kind: "card_debt_paid", currency, amount_minor: -take, trip_id: d.trip_id, at: now }).execute();
    const left = owed - take;
    await trx
      .updateTable("rider_card_debts")
      .set(left > 0 ? { amount_minor: left } : { status: "paid", paid_by: "credit", paid_at: now, next_retry_at: null }) // a paid debt keeps what it was (amount_minor > 0), like a waived one
      .where("debt_id", "=", d.debt_id)
      .execute();
    if (left > 0) await dropSmallDebt(trx, d.debt_id, now); // a rest too small to charge: Movera carries it
    balance -= take;
    paid += take;
    if (left === 0) await noticePaidByCredit(trx, riderId, d.zone_id ?? null, { amountMinor: owed, currency }, d.ended_at ?? d.created_at, d.trip_id, now);
  }
  return paid;
}

/** The same in its own short transaction (after settleTrip's record committed; never inside a trip-row lock). */
export async function payCardDebtWithCredit(db: Db, riderId: string, currency: string, now: Date): Promise<number> {
  return db.transaction().execute((trx) => creditPaysCardDebt(trx, riderId, currency, now));
}

/**
 * Crash-safe step of the card sweep: a rider left with a real balance above 0 beside an open / next_payment card debt
 * of the same currency (a crash between the debt and the credit step, an older server copy) is paid now. A failure is
 * logged and tried again on the next run; it never stops the sweep.
 */
export async function healCreditPaysCardDebt(db: Db, now: Date, limit = 50): Promise<number> {
  try {
    const pairs = await db
      .selectFrom("rider_card_debts as d")
      .innerJoin("rider_wallets as w", (j) => j.onRef("w.rider_id", "=", "d.rider_id").onRef("w.currency", "=", "d.currency"))
      .select(["d.rider_id", "d.currency"])
      .distinct()
      .where("d.status", "in", [...COUNTED])
      .where((eb) => eb.or([eb("d.paid_by", "is", null), sql<boolean>`(d.paid_by LIKE 'claim:%' AND split_part(d.paid_by, ':', 3)::bigint <= ${now.getTime()})`]))
      .where("w.balance_minor", ">", "0")
      .limit(limit)
      .execute();
    let paid = 0;
    for (const p of pairs) paid += await payCardDebtWithCredit(db, p.rider_id, p.currency, now);
    return paid;
  } catch (error) {
    console.warn(JSON.stringify({ msg: "card job: credit pays card debt failed; tried again next run", error: (error as Error).message.slice(0, 200) }));
    return 0;
  }
}

/** debtWallet.notices: paidByCredit, in the rider's language, opening the Wallet. */
async function noticePaidByCredit(trx: Trx, riderId: string, zoneId: string | null, amount: Money, rideAt: Date, tripId: string, now: Date): Promise<void> {
  // v0.18.230 (debtWallet.erasedRider.tries): an erased rider gets no notice of any kind.
  if ((await trx.selectFrom("riders").select("erased_at").where("rider_id", "=", riderId).executeTakeFirst())?.erased_at) return;
  const lang = await noticeLanguage(trx, { actor: "rider", id: riderId }, zoneId);
  const { texts, ...text } = noticeTexts(lang, (l) => ({ title: DW.texts["paid"]![l].split(".")[0]!, body: DW.texts["paidByCredit"]![l].replace("{amount}", moneyText(amount)).replace("{date}", rideAt.toISOString().slice(0, 10)) }));
  await notify(trx, { audience: "rider", subjectId: riderId, kind: "card_debt_paid_by_credit", ...text, deepLink: "movera-rider://wallet", tripId, data: { tripId, texts } }, now);
}

/**
 * GET /wallet/entries (debtWallet.olderApps, Fable F1): an app built on a contract below 0.18.228 (or without
 * X-Contract-Version) does not know the kind card_debt_paid; it gets charge (money that left the wallet). Every other
 * kind, and every newer app, gets the entry as stored.
 */
export function entriesForApp<P extends { items: Array<{ kind: string }> }>(page: P, contractVersion: unknown): P {
  if (contractAtLeast(contractVersion, CARD_DEBT_WALLET_SINCE)) return page;
  return { ...page, items: page.items.map((e) => (e.kind === "card_debt_paid" ? { ...e, kind: "charge" } : e)) };
}
