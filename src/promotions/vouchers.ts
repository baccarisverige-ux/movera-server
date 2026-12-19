import { sql } from "kysely";
import type { Executor, Trx } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { newId } from "../ids.js";
import { auditPromotion, promoId } from "./audit.js";
import { requireMay } from "./roles.js";
import { windowOf } from "./time.js";
import { creditPaysCardDebt } from "../payments/cardDebtWallet.js";

/**
 * v0.18.213 draft (contract.json#promotions.vouchers; owner change 2026-12-09 via the supervisor): a voucher is redeemed
 * on the Wallet screen and its amount is CREDITED to the rider's wallet (a Movera-funded credit). It is never a ride
 * discount and never competes with a promotion. POST /rider/vouchers/redeem { code }:
 * - idempotent per rider + code: the same rider redeeming again gets the same answer (alreadyRedeemed true), no 2nd credit;
 * - at most maxUsesTotal riders and at most budgetMinor in total (409 voucher_used);
 * - only between its start and end in zone local time, and while running (409 voucher_expired after the end);
 * - an unknown, paused, not yet started or malformed code is 400 voucher_invalid (one answer: no hint which part failed).
 * The voucher row is locked for the whole redeem, so two riders never both take the last use or budget.
 * The wallet gets one wallet_entries row (kind adjustment, +amount) and rider_wallets moves by +amount.
 */

export type VoucherInput = {
  code: string;
  country: string;
  currency: string;
  timeZone: string;
  amountMinor?: number | null;
  maxUsesTotal?: number | null;
  budgetMinor?: number | null;
  startsLocal: string;
  endsLocal: string;
};

export type VoucherRow = {
  voucher_id: string; code: string; country: string; currency: string; amount_minor: string; max_uses_total: number; budget_minor: string;
  time_zone: string; starts_local: string; ends_local: string; starts_at: Date; ends_at: Date; status: "running" | "paused" | "ended";
  uses: number; paid_minor: string; version: number; created_by: string; created_at: Date;
};

export const normaliseCode = (code: string): string => code.trim().toUpperCase();
const CODE = /^[A-Z0-9-]{4,24}$/;
const positive = (v: number | null | undefined): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

/** The save rules; the first problem answers with its own reason. */
export function voucherProblem(input: VoucherInput): string | null {
  if (!CODE.test(normaliseCode(input.code))) return "voucher_code_invalid";
  if (!positive(input.amountMinor) || !positive(input.maxUsesTotal) || !positive(input.budgetMinor)) return "fraud_limits_required";
  if (input.budgetMinor < input.amountMinor) return "limits_invalid";
  return null;
}

export async function createVoucher(trx: Trx, who: { subjectId: string; role?: string; perms?: readonly string[] }, input: VoucherInput, now: Date): Promise<VoucherRow> {
  requireMay(who, "voucher");
  const problem = voucherProblem(input);
  if (problem !== null) throw badRequest(`The voucher cannot be saved: ${problem}.`, problem);
  const code = normaliseCode(input.code);
  const { startsAt, endsAt } = await windowOf(trx, input.startsLocal, input.endsLocal, input.timeZone);
  const voucherId = promoId("vch");
  const inserted = await sql<VoucherRow>`
    INSERT INTO vouchers (voucher_id, code, country, currency, amount_minor, max_uses_total, budget_minor, time_zone, starts_local, ends_local,
      starts_at, ends_at, created_by, created_at, updated_at)
    VALUES (${voucherId}, ${code}, ${input.country}, ${input.currency}, ${input.amountMinor}, ${input.maxUsesTotal}, ${input.budgetMinor}, ${input.timeZone},
      ${input.startsLocal}, ${input.endsLocal}, ${startsAt}, ${endsAt}, ${who.subjectId}, ${now}, ${now})
    ON CONFLICT (code) DO NOTHING
    RETURNING *`.execute(trx);
  const row = inserted.rows[0];
  if (row === undefined) throw new ApiError("conflict", "This code is already used by another voucher.", { reason: "voucher_code_taken" });
  await auditPromotion(trx, who.subjectId, "voucher.create", "voucher", voucherId, { code, amountMinor: input.amountMinor, maxUsesTotal: input.maxUsesTotal, budgetMinor: input.budgetMinor });
  return row;
}

export type Redeemed = {
  voucherId: string;
  code: string;
  credited: { amountMinor: number; currency: string };
  balance: { amountMinor: number; currency: string };
  redeemedAt: string;
  alreadyRedeemed: boolean;
};

const invalid = () => badRequest("This code is not valid.", "voucher_invalid");

async function balanceOf(ex: Executor, riderId: string, currency: string): Promise<number> {
  const r = await sql<{ b: string }>`SELECT balance_minor AS b FROM rider_wallets WHERE rider_id = ${riderId} AND currency = ${currency}`.execute(ex);
  return Number(r.rows[0]?.b ?? 0);
}

/** POST /rider/vouchers/redeem: credit the rider's wallet once per rider + code. */
export async function redeemVoucher(trx: Trx, riderId: string, rawCode: string, now: Date): Promise<Redeemed> {
  const code = normaliseCode(rawCode);
  if (!CODE.test(code)) throw invalid();
  const r = await sql<VoucherRow>`SELECT * FROM vouchers WHERE code = ${code} FOR UPDATE`.execute(trx);
  const v = r.rows[0];
  if (v === undefined) throw invalid();
  const answer = async (amountMinor: number, at: Date, alreadyRedeemed: boolean): Promise<Redeemed> => ({
    voucherId: v.voucher_id, code, credited: { amountMinor, currency: v.currency }, balance: { amountMinor: await balanceOf(trx, riderId, v.currency), currency: v.currency },
    redeemedAt: at.toISOString(), alreadyRedeemed,
  });
  const before = await sql<{ amount_minor: string; created_at: Date }>`SELECT amount_minor, created_at FROM voucher_redemptions WHERE voucher_id = ${v.voucher_id} AND rider_id = ${riderId}`.execute(trx);
  if (before.rows[0] !== undefined) return answer(Number(before.rows[0].amount_minor), before.rows[0].created_at, true);
  if (v.status === "ended" || now.getTime() >= v.ends_at.getTime()) throw new ApiError("conflict", "This code has expired.", { reason: "voucher_expired" });
  if (v.status !== "running" || now.getTime() < v.starts_at.getTime()) throw invalid();
  const amount = Number(v.amount_minor);
  if (v.uses >= v.max_uses_total || Number(v.paid_minor) + amount > Number(v.budget_minor)) throw new ApiError("conflict", "This code has been used up.", { reason: "voucher_used" });
  const entryId = newId("wlt", now.getTime());
  await sql`INSERT INTO wallet_entries (entry_id, rider_id, kind, currency, amount_minor, trip_id, at) VALUES (${entryId}, ${riderId}, 'adjustment', ${v.currency}, ${amount}, NULL, ${now})`.execute(trx);
  await sql`
    INSERT INTO rider_wallets (rider_id, currency, balance_minor, updated_at) VALUES (${riderId}, ${v.currency}, ${amount}, ${now})
    ON CONFLICT (rider_id, currency) DO UPDATE SET balance_minor = rider_wallets.balance_minor + ${amount}, updated_at = ${now}`.execute(trx);
  await sql`
    INSERT INTO voucher_redemptions (redemption_id, voucher_id, rider_id, entry_id, currency, amount_minor, created_at)
    VALUES (${promoId("vrd")}, ${v.voucher_id}, ${riderId}, ${entryId}, ${v.currency}, ${amount}, ${now})`.execute(trx);
  await sql`UPDATE vouchers SET uses = uses + 1, paid_minor = paid_minor + ${amount}, updated_at = ${now} WHERE voucher_id = ${v.voucher_id}`.execute(trx);
  await auditPromotion(trx, null, "voucher.redeem", "voucher", v.voucher_id, { riderId, entryId, amountMinor: amount, currency: v.currency });
  await creditPaysCardDebt(trx, riderId, v.currency, now); // v0.18.228 debtWallet.creditPaysDebt (W3)
  return answer(amount, now, false);
}
