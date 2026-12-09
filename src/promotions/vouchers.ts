import { sql } from "kysely";
import type { Executor, Trx } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { auditPromotion, promoId } from "./audit.js";
import { runningAt } from "./lock.js";
import { requireMay } from "./roles.js";
import { usesTaken, ridesTaken, voucherOffer, type VoucherRow } from "./store.js";
import { windowOf } from "./time.js";
import type { Offer } from "./engine.js";

/**
 * v0.18.213 draft (contract.json#promotions.vouchers; Fable fix 4, decisions :294 "voucher wins unless the rider removes
 * it"): a code with the same rules as a promotion (percent, cap per ride, min fare, ride types, dates in zone local
 * time) plus max uses in total and per rider, a budget and a min distance (fraud limits required). Redeemed at quote,
 * held at booking, counted at completion, released on cancel (holds.ts, the same ledger as promotions).
 */

export type VoucherInput = {
  code: string;
  country: string;
  currency: string;
  timeZone: string;
  promotionId?: string | null;
  percentOff: number;
  capMinor?: number | null;
  minFareMinor?: number;
  categoryIds?: string[];
  maxUsesTotal?: number | null;
  maxUsesPerRider?: number | null;
  budgetMinor?: number | null;
  minDistanceMeters?: number;
  startsLocal: string;
  endsLocal: string;
};

export const normaliseCode = (code: string): string => code.trim().toUpperCase();
const CODE = /^[A-Z0-9-]{4,24}$/;

const positive = (v: number | null | undefined): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

/** The save rules; the first problem answers with its own reason. */
export function voucherProblem(input: VoucherInput): string | null {
  if (!CODE.test(normaliseCode(input.code))) return "voucher_code_invalid";
  if (!Number.isInteger(input.percentOff) || input.percentOff < 1 || input.percentOff > 100) return "percent_invalid";
  if (!positive(input.capMinor) || !positive(input.maxUsesTotal) || !positive(input.maxUsesPerRider) || !positive(input.budgetMinor)) return "fraud_limits_required";
  if ((input.minFareMinor ?? 0) < 0 || (input.minDistanceMeters ?? 0) < 0) return "limits_invalid";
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
    INSERT INTO vouchers (voucher_id, code, country, promotion_id, percent_off, cap_minor, min_fare_minor, category_ids, max_uses_total,
      max_uses_per_rider, budget_minor, min_distance_meters, currency, time_zone, starts_local, ends_local, starts_at, ends_at, created_by, created_at, updated_at)
    VALUES (${voucherId}, ${code}, ${input.country}, ${input.promotionId ?? null}, ${input.percentOff}, ${input.capMinor}, ${input.minFareMinor ?? 0},
      ${input.categoryIds ?? []}, ${input.maxUsesTotal}, ${input.maxUsesPerRider}, ${input.budgetMinor}, ${input.minDistanceMeters ?? 0}, ${input.currency},
      ${input.timeZone}, ${input.startsLocal}, ${input.endsLocal}, ${startsAt}, ${endsAt}, ${who.subjectId}, ${now}, ${now})
    ON CONFLICT (code) DO NOTHING
    RETURNING *`.execute(trx);
  const row = inserted.rows[0];
  if (row === undefined) throw new ApiError("conflict", "This code is already used by another voucher.", { reason: "voucher_code_taken" });
  await auditPromotion(trx, who.subjectId, "voucher.create", "voucher", voucherId, { code, percentOff: input.percentOff, budgetMinor: input.budgetMinor });
  return row;
}

export type VoucherCheck = { status: "applied"; row: VoucherRow; offer: Offer } | { status: "unknown" | "expired" | "paused" | "used_up" | "other_country" };

/** The typed code for this rider and instant: usable, or why not (the quote then shows the best promotion instead). */
export async function checkVoucher(ex: Executor, code: string, riderId: string, country: string, currency: string, at: Date): Promise<VoucherCheck> {
  const r = await sql<VoucherRow>`SELECT * FROM vouchers WHERE code = ${normaliseCode(code)}`.execute(ex);
  const row = r.rows[0];
  if (row === undefined) return { status: "unknown" };
  if (row.country !== country || row.currency !== currency) return { status: "other_country" };
  if (row.status === "ended" || at.getTime() >= row.ends_at.getTime()) return { status: "expired" };
  if (row.status === "paused" || !runningAt({ startsAt: row.starts_at, endsAt: row.ends_at }, at)) return { status: "paused" };
  if ((await usesTaken(ex, row.voucher_id)) >= row.max_uses_total) return { status: "used_up" };
  if ((await ridesTaken(ex, "voucher", row.voucher_id, riderId)) >= row.max_uses_per_rider) return { status: "used_up" };
  return { status: "applied", row, offer: voucherOffer(row) };
}

/** "Redeem at quote": the code the rider typed is bound to the quote it priced (one row per quote). */
export async function recordRedemption(ex: Executor, voucherId: string, riderId: string, quoteId: string, amountMinor: number, now: Date): Promise<void> {
  await sql`
    INSERT INTO voucher_redemptions (redemption_id, voucher_id, rider_id, quote_id, amount_minor, created_at)
    VALUES (${promoId("vrd")}, ${voucherId}, ${riderId}, ${quoteId}, ${amountMinor}, ${now})
    ON CONFLICT (quote_id) DO NOTHING`.execute(ex);
}
