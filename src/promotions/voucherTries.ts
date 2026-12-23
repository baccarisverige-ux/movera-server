import type { Db, Executor } from "../db/db.js";
import { ApiError } from "../http/errors.js";

/**
 * L-VOUCHER-WRONG-CODES (leading session 2026-12-23, questions 26 and 29; contract 0.18.253 to follow): wrong voucher codes
 * are counted per rider. MAX wrong codes within WINDOW stop the tries for STOP, counted from the wrong code that reached
 * MAX; that code itself is already answered with the stop (as the 5th wrong sign-in code is). A right code, an expired or
 * a used-up one is never counted (only voucher_invalid is). 429 rate_limited, reason voucher_tries_limit, Retry-After.
 */
export const VOUCHER_TRIES = { max: 5, windowMs: 15 * 60_000, stopMs: 15 * 60_000 } as const;
const DAY_MS = 24 * 3_600_000;

const stopped = (retryAfterMs: number) =>
  new ApiError("rate_limited", "Too many wrong codes. Try again later.", { reason: "voucher_tries_limit", retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) });

/** When the stop of this rider ends, or null: the latest moment MAX wrong codes fell within WINDOW, plus STOP. */
async function stopEnd(ex: Executor, riderId: string, now: Date): Promise<Date | null> {
  const since = new Date(now.getTime() - VOUCHER_TRIES.windowMs - VOUCHER_TRIES.stopMs);
  const rows = await ex.selectFrom("voucher_code_tries").select("at").where("rider_id", "=", riderId).where("at", ">", since).orderBy("at", "asc").execute();
  let end: Date | null = null;
  for (let i = VOUCHER_TRIES.max - 1; i < rows.length; i++) {
    const last = rows[i]!.at;
    if (last.getTime() - rows[i - VOUCHER_TRIES.max + 1]!.at.getTime() < VOUCHER_TRIES.windowMs) end = new Date(last.getTime() + VOUCHER_TRIES.stopMs);
  }
  return end !== null && end.getTime() > now.getTime() ? end : null;
}

/** Before a redeem: 429 while the rider is stopped. */
export async function checkVoucherTries(ex: Executor, riderId: string, now: Date): Promise<void> {
  const end = await stopEnd(ex, riderId, now);
  if (end !== null) throw stopped(end.getTime() - now.getTime());
}

/** After a redeem answered voucher_invalid (outside its transaction): the wrong code is counted; the one that reaches MAX is the stop. */
export async function countWrongVoucher(db: Db, riderId: string, now: Date, error: unknown): Promise<unknown> {
  if (!(error instanceof ApiError) || error.options.reason !== "voucher_invalid") return error;
  await db.insertInto("voucher_code_tries").values({ rider_id: riderId, at: now }).execute();
  const end = await stopEnd(db, riderId, now);
  return end === null ? error : stopped(end.getTime() - now.getTime());
}

/** Housekeeping: rows older than a day. */
export async function purgeVoucherTries(ex: Executor, now: Date, limit: number): Promise<number> {
  const cut = new Date(now.getTime() - DAY_MS);
  const old = ex.selectFrom("voucher_code_tries").select("try_id").where("at", "<", cut).limit(limit);
  const gone = await ex.deleteFrom("voucher_code_tries").where("at", "<", cut).where("try_id", "in", old).executeTakeFirst();
  return Number(gone.numDeletedRows);
}
