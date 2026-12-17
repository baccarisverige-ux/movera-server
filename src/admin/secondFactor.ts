import type { Db, Trx } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { ADMIN } from "./auth.js";
import { useRecoveryCode, verifyFreshTotp } from "./totp.js";

/**
 * Fable step 3 F6 (contract.json#adminTwoFactor.freshCode): THE check of a fresh second factor for an admin action
 * (the 2FA switch, a reset, and from step 4 the single-admin self-approval). One lock with sign-in: the admin's e-mail
 * with 5 failures in 15 minutes → 429 sign_in_locked BEFORE any code is tried; a wrong code or recovery code → 403
 * invalid_totp_code, and (through withSecondFactorFailures, outside the rolled-back transaction) one row in
 * admin_sign_in_failures, so a stolen session cannot try codes without limit.
 */
export type SecondFactorProof = { totpCode?: string | undefined; recoveryCode?: string | undefined };
const WRONG = "second_factor_wrong";
const wrong = () => new ApiError("forbidden", "Enter a new code from your authenticator app.", { reason: "invalid_totp_code", details: [WRONG] });

async function lockedUntil(ex: Trx | Db, email: string, now: Date): Promise<number | null> {
  const rows = await ex.selectFrom("admin_sign_in_failures").select("at").where("email", "=", email).where("at", ">", new Date(now.getTime() - ADMIN.failureWindowMs)).orderBy("at").execute();
  if (rows.length < ADMIN.failuresPerEmail) return null;
  return rows[rows.length - ADMIN.failuresPerEmail]!.at.getTime() + ADMIN.failureWindowMs;
}

/** In the action's transaction: lock first, then the code (replay-safe), else 403 (counted by withSecondFactorFailures). */
export async function requireFreshSecondFactor(trx: Trx, adminId: string, proof: SecondFactorProof, now: Date): Promise<"totp" | "recovery"> {
  const admin = await trx.selectFrom("admins").select("email").where("admin_id", "=", adminId).executeTakeFirstOrThrow();
  const until = await lockedUntil(trx, admin.email, now);
  if (until !== null) throw new ApiError("rate_limited", "Too many wrong codes. Try again later.", { reason: "sign_in_locked", retryAfterSeconds: Math.max(1, Math.ceil((until - now.getTime()) / 1000)) });
  if (proof.totpCode !== undefined) {
    if (await verifyFreshTotp(trx, adminId, proof.totpCode, now)) return "totp";
  } else if (proof.recoveryCode !== undefined) {
    if ((await useRecoveryCode(trx, adminId, proof.recoveryCode, now)) !== null) return "recovery";
  }
  throw wrong();
}

/** Runs the action; a wrong second factor is written to admin_sign_in_failures after its transaction rolled back. */
export async function withSecondFactorFailures<T>(db: Db, adminId: string, ip: string | undefined, now: Date, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ApiError && error.options.details?.includes(WRONG)) {
      const admin = await db.selectFrom("admins").select("email").where("admin_id", "=", adminId).executeTakeFirst();
      if (admin) await db.insertInto("admin_sign_in_failures").values({ email: admin.email, ip: ip ?? null, at: now }).execute();
      throw new ApiError("forbidden", error.message, { reason: "invalid_totp_code" });
    }
    throw error;
  }
}
