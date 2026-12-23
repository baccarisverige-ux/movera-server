import { sql } from "kysely";
import type { Db, Executor } from "../db/db.js";
import { ApiError } from "../http/errors.js";

/**
 * L-VOUCHER-WRONG-CODES (contract 0.18.253 promotions.vouchers.triesLimit): wrong voucher codes are counted per rider.
 * After MAX wrong codes (each still answered 400 voucher_invalid) within WINDOW, every redeem of that rider answers 429
 * rate_limited, reason voucher_tries_limit, Retry-After, for STOP from the wrong code that reached MAX. A right code, an
 * expired or a used-up one is never counted (only voucher_invalid is).
 * L-VOUCHER-TRIES-RACE: each redeem first reserves a pending try under a per-rider lock, and pending tries count, so codes
 * sent at the same moment cannot all pass the check.
 */
export const VOUCHER_TRIES = { max: 5, windowMs: 15 * 60_000, stopMs: 15 * 60_000 } as const;
/** A pending try whose redeem never finished (a crash) stops counting after this. */
const PENDING_MS = 2 * 60_000;
const DAY_MS = 24 * 3_600_000;

const stopped = (retryAfterMs: number) =>
  new ApiError("rate_limited", "Too many wrong codes. Try again later.", { reason: "voucher_tries_limit", retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) });

/** When the stop of this rider ends, or null: the latest moment MAX wrong codes fell within WINDOW, plus STOP. */
async function stopEnd(ex: Executor, riderId: string, now: Date): Promise<Date | null> {
  const since = new Date(now.getTime() - VOUCHER_TRIES.windowMs - VOUCHER_TRIES.stopMs);
  const rows = await ex
    .selectFrom("voucher_code_tries")
    .select("at")
    .where("rider_id", "=", riderId)
    .where("at", ">", since)
    .where((eb) => eb.or([eb("state", "=", "wrong"), eb("at", ">", new Date(now.getTime() - PENDING_MS))]))
    .orderBy("at", "asc")
    .orderBy("try_id", "asc")
    .execute();
  let end: Date | null = null;
  for (let i = VOUCHER_TRIES.max - 1; i < rows.length; i++) {
    const last = rows[i]!.at;
    if (last.getTime() - rows[i - VOUCHER_TRIES.max + 1]!.at.getTime() < VOUCHER_TRIES.windowMs) end = new Date(last.getTime() + VOUCHER_TRIES.stopMs);
  }
  return end !== null && end.getTime() > now.getTime() ? end : null;
}

/**
 * Before a redeem: under one lock per rider, 429 while the rider is stopped (pending tries count), else a pending try is
 * reserved and its id returned. Answer it with settleVoucherTry once the redeem has its answer.
 */
export async function reserveVoucherTry(db: Db, riderId: string, now: Date): Promise<string> {
  return db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`voucher_code_tries:${riderId}`}))`.execute(trx);
    const end = await stopEnd(trx, riderId, now);
    if (end !== null) throw stopped(end.getTime() - now.getTime());
    const row = await trx.insertInto("voucher_code_tries").values({ rider_id: riderId, at: now, state: "pending" }).returning("try_id").executeTakeFirstOrThrow();
    return String(row.try_id);
  });
}

/** After the redeem (outside its transaction): voucher_invalid keeps the try as wrong; any other answer removes it. */
export async function settleVoucherTry(db: Db, tryId: string, error: unknown): Promise<void> {
  if (error instanceof ApiError && error.options.reason === "voucher_invalid") await db.updateTable("voucher_code_tries").set({ state: "wrong" }).where("try_id", "=", tryId).execute();
  else await db.deleteFrom("voucher_code_tries").where("try_id", "=", tryId).execute();
}

/** Housekeeping: rows older than a day. */
export async function purgeVoucherTries(ex: Executor, now: Date, limit: number): Promise<number> {
  const cut = new Date(now.getTime() - DAY_MS);
  const old = ex.selectFrom("voucher_code_tries").select("try_id").where("at", "<", cut).limit(limit);
  const gone = await ex.deleteFrom("voucher_code_tries").where("at", "<", cut).where("try_id", "in", old).executeTakeFirst();
  return Number(gone.numDeletedRows);
}
