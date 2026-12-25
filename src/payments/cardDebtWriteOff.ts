import { sql } from "kysely";
import { audit } from "../admin/audit.js";
import { contract } from "../contract/contract.js";
import type { Db, Executor } from "../db/db.js";
import { moneyText } from "../rules/money.js";
import { liveClaim, retrySettingsOfZone } from "./cardDebtRetry.js";
import { tripWalletOffSessionAllowed } from "./walletAgreement.js";
import { alertOnce } from "./cardEvents.js";
import "./cardSchema.js";

/**
 * v0.18.230 L-ERASED-DEBT-WRITEOFF (contract.json#debtWallet.erasedRider; owner answer A: finish the remaining daily
 * tries, then automatic write-off, then delete the card data; no notices to the erased rider. Owner 2026-12-19 "14 days
 * (Recommended)"). A card step (cardSweep.ts), AFTER Movera credit pays card debts (rideCard.ts cardSweep heal) and BEFORE
 * the card-data erase (cardErase.ts), so the erase is no longer blocked forever by a debt nobody can pay.
 *
 * A debt of an erased rider (riders.erased_at set) is written off when, and only when (writeOffReason):
 *   (a) next_payment; (b) open with tries >= maxTries of the ride's zone; (c) open with no card (no payment_method_id: no
 *   try can ever happen), at once; (d) open and now >= greatest(erased_at, coalesce(last_try_at, created_at)) + 14 days.
 * A temporary block (the zone's cardDebtRetry off, the networkGuard) is only (d). Never while a card op of the debt is
 * pending / not recorded or a live claim holds it. A disputed debt is never written off: ONE card alert per debt instead
 * (no person data). Under the debt row lock with the status re-checked; the UPDATE has WHERE status IN ('open',
 * 'next_payment'), so a rerun changes 0 rows and audits nothing. Nothing is sent to the rider. Movera's loss only: the
 * driver's earnings are never read or written here (moneyBase.debtWrittenOff).
 */
const ER = (contract as unknown as { debtWallet: { erasedRider: { writeOffDays: number } } }).debtWallet.erasedRider;
/** N (owner 2026-12-19: 14 days): the one number in the code; contract.json#debtWallet.erasedRider.writeOffDays says the same. */
export const WRITE_OFF_DAYS = 14;
if (ER.writeOffDays !== WRITE_OFF_DAYS) throw new Error(`contract debtWallet.erasedRider.writeOffDays ${ER.writeOffDays} != server ${WRITE_OFF_DAYS}`);
export const WRITTEN_OFF_BY = "system:erased_rider";
const DAY_MS = 86_400_000;

export type WriteOffReason = "next_payment" | "max_tries" | "no_card" | "day_14";
export type WriteOffInput = {
  erased: boolean;
  status: string;
  tries: number;
  maxTries: number;
  paymentMethodId: string | null;
  cardOpPending: boolean;
  /** v0.18.316 (debtWallet.erasedRider.walletRide): the debt of an Apple Pay / Google Pay ride whose tries never ended: it waits for the rider from the start. */
  waitsForRider?: boolean;
  erasedAt: Date | null;
  lastTryAt: Date | null;
  createdAt: Date;
  now: Date;
};

/** The pure rule (contracts fixtures/card_debt_wallet.json#erasedWriteOff, one to one). Null = not written off now. */
export function writeOffReason(x: WriteOffInput): WriteOffReason | null {
  if (!x.erased || x.cardOpPending) return null;
  if (x.status === "next_payment" && !x.waitsForRider) return "next_payment";
  if (x.status !== "open" && x.status !== "next_payment") return null;
  if (x.tries >= x.maxTries) return "max_tries";
  if (!x.paymentMethodId) return "no_card";
  const from = Math.max(x.erasedAt?.getTime() ?? 0, (x.lastTryAt ?? x.createdAt).getTime());
  return x.now.getTime() >= from + WRITE_OFF_DAYS * DAY_MS ? "day_14" : null;
}

/** The one card alert of a disputed debt of an erased rider (debtWallet.erasedRider.notWrittenOff); null otherwise. */
export function erasedDisputedAlertKey(debtId: string, status: string, erased: boolean): string | null {
  return erased && status === "disputed" ? `erased_disputed:${debtId}` : null;
}

/**
 * A charge of this debt still out: pending in the outbox, or answered but not recorded yet (the same unrecorded ops the
 * daily job finishes, dailyCardDebtTries). The write-off waits for it (a late paid answer still settles as paid).
 */
const cardOpOut = sql<boolean>`EXISTS (
  SELECT 1 FROM card_ops o
  WHERE o.ref_id = d.debt_id AND o.kind = 'charge' AND o.op_key LIKE 'card_debt:%'
    AND NOT EXISTS (SELECT 1 FROM rider_card_debt_tries x WHERE x.op_key = o.op_key)
    AND (o.status = 'pending'
      OR (split_part(o.op_key, ':', 3) ~ '^[0-9]+$' AND split_part(o.op_key, ':', 3)::int >= d.retries)
      OR split_part(o.op_key, ':', 3) = 'next'
      OR (split_part(o.op_key, ':', 3) = 'pay' AND coalesce(o.result->>'abandoned', 'false') <> 'true')))`;

/**
 * Fable F1: Movera credit pays card debts first (debtWallet.creditPaysDebt). While the rider has a real balance above 0 in
 * the debt's currency, the debt is NOT written off (the credit heal pays it on its next run). A plain read, never
 * creditPaysCardDebt here: that takes rider -> wallet -> debt locks, and this step holds the debt lock (deadlock).
 */
const walletAboveZero = async (ex: Executor, riderId: string, currency: string) =>
  Number((await ex.selectFrom("rider_wallets").select("balance_minor").where("rider_id", "=", riderId).where("currency", "=", currency).executeTakeFirst())?.balance_minor ?? 0) > 0;

const triesOf = async (ex: Executor, debtId: string, retries: number) =>
  retries + Number((await ex.selectFrom("rider_card_debt_tries").select(sql<number>`count(*)::int`.as("n")).where("debt_id", "=", debtId).executeTakeFirst())?.n ?? 0);

/**
 * The card job step. Returns what it did. A failure of one debt is logged and tried again next run; it never stops the
 * others or the job.
 */
export async function writeOffErasedDebts(db: Db, now: Date, limit = 200): Promise<{ writtenOff: number; alerts: number }> {
  const rows = await db
    .selectFrom("rider_card_debts as d")
    .innerJoin("riders as r", "r.rider_id", "d.rider_id")
    .leftJoin("trips as t", "t.trip_id", "d.trip_id")
    .select(["d.debt_id", "d.trip_id", "d.rider_id", "d.status", "d.amount_minor", "d.currency", "d.payment_method_id", "d.retries", "d.created_at", "d.last_try_at", "d.paid_by", "d.stop_reason", "r.erased_at", "t.zone_id"])
    .select(cardOpOut.as("op_out"))
    .where("r.erased_at", "is not", null)
    .where((eb) =>
      eb.or([
        eb("d.status", "in", ["open", "next_payment"]),
        // A disputed debt only until its one alert is written.
        eb.and([eb("d.status", "=", "disputed"), sql<boolean>`NOT EXISTS (SELECT 1 FROM card_alerts a WHERE a.alert_key = 'erased_disputed:' || d.debt_id)`]),
      ]),
    )
    .orderBy("d.created_at")
    .orderBy("d.debt_id")
    .limit(limit)
    .execute();
  const out = { writtenOff: 0, alerts: 0 };
  for (const d of rows) {
    try {
      const alertKey = erasedDisputedAlertKey(d.debt_id, d.status, true);
      if (alertKey) {
        // No person data: no rider id, name, phone, e-mail or card; only the debt id and the amount.
        const amount = { amountMinor: Number(d.amount_minor), currency: d.currency };
        await alertOnce(db, alertKey, { zoneId: d.zone_id ?? null, tripId: d.trip_id, title: "A disputed card debt of an erased account waits for an admin", detail: `${d.debt_id} · ${moneyText(amount)} (${amount.amountMinor} ${amount.currency} minor units)` }, now);
        out.alerts++;
        continue;
      }
      if (d.op_out || liveClaim(d.paid_by, now) || (await walletAboveZero(db, d.rider_id, d.currency))) continue;
      const { maxTries } = await retrySettingsOfZone(db, d.zone_id ?? null);
      const waitsForRider = d.status === "next_payment" && d.stop_reason === null && !(await tripWalletOffSessionAllowed(db, d.trip_id));
      const first = writeOffReason({ erased: true, status: d.status, tries: await triesOf(db, d.debt_id, d.retries), maxTries, paymentMethodId: d.payment_method_id, cardOpPending: false, waitsForRider, erasedAt: d.erased_at, lastTryAt: d.last_try_at, createdAt: d.created_at, now });
      if (!first) continue;
      const done = await db.transaction().execute(async (trx) => {
        // Under the debt row lock: everything read again (a refund, a dispute, Movera credit or a try may have won).
        const locked = await trx
          .selectFrom("rider_card_debts as d")
          .select(["d.debt_id", "d.status", "d.amount_minor", "d.currency", "d.payment_method_id", "d.retries", "d.created_at", "d.last_try_at", "d.paid_by"])
          .select(cardOpOut.as("op_out"))
          .where("d.debt_id", "=", d.debt_id)
          .forUpdate("d")
          .executeTakeFirst();
        if (!locked || locked.op_out || liveClaim(locked.paid_by, now) || (await walletAboveZero(trx, d.rider_id, locked.currency))) return false;
        const tries = await triesOf(trx, locked.debt_id, locked.retries);
        const reason = writeOffReason({ erased: true, status: locked.status, tries, maxTries, paymentMethodId: locked.payment_method_id, cardOpPending: false, waitsForRider, erasedAt: d.erased_at, lastTryAt: locked.last_try_at, createdAt: locked.created_at, now });
        if (!reason) return false;
        const res = await trx
          .updateTable("rider_card_debts")
          .set({ status: "written_off", written_off_at: now, written_off_by: WRITTEN_OFF_BY, next_retry_at: null, paid_by: null })
          .where("debt_id", "=", locked.debt_id)
          .where("status", "in", ["open", "next_payment"])
          .executeTakeFirst();
        if (Number(res.numUpdatedRows) !== 1) return false;
        await audit(trx, { adminId: null, action: "card_debt.write_off", targetType: "trip", targetId: d.trip_id, zoneId: d.zone_id ?? null, detail: { debtId: locked.debt_id, riderId: d.rider_id, amountMinor: Number(locked.amount_minor), currency: locked.currency, tries, reason: "erased_rider", rule: reason }, at: now });
        return true;
      });
      if (done) out.writtenOff++;
    } catch (error) {
      console.warn(JSON.stringify({ msg: "card job: erased debt write-off failed; tried again next run", ref: d.debt_id, error: (error as Error).message.slice(0, 200) }));
    }
  }
  return out;
}
