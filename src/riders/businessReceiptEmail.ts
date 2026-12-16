import "./businessReceiptEmailSchema.js";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { sql } from "kysely";
import type { Db, Executor, Trx } from "../db/db.js";
import type { EmailSender } from "../email/resend.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { noticeLanguage } from "../notifications/noticeLanguage.js";
import { adminMasksRiders, maskEmail } from "../admin/masking.js";
import { riderInZones, zonesOf } from "../admin/lists.js";
import type { Principal } from "../auth/guard.js";

/**
 * Payment screens D-5 (owner 2026-12-15, pictures 9a–9g; Fable P2 rulings 2026-12-16): a Business rider's WORK e-mail
 * for ride receipts. The rider types it, a code goes to it, the code verifies it. The pattern of the account e-mail
 * change (src/auth/accountChange.ts), with its own numbers:
 * - a 6-digit code, valid 10 minutes; a new code for the same address only 60 s after the last one;
 * - 5 wrong tries per code, and wrong tries of the last hour carry over to a new code;
 * - per rider AND per address (so the form cannot mail-bomb someone): 3 starts per hour whose e-mail the service
 *   accepted (or is still sending), and 10 starts per hour counting every start;
 * - the code is stored hashed (sha256 of challenge id + code), compared in constant time, bound to the rider; it dies
 *   on verify; the address is never written to a log;
 * - the verified address stays until a NEW one is verified (Change never leaves the rider with none);
 * - the e-mail service down: delivery 'pending_provider', never a server error.
 * businessReceiptAddressForRider is the one function the receipt sender (P1) calls.
 */
export const WORK_EMAIL = {
  codeLength: 6,
  expiresSeconds: 600,
  resendAfterSeconds: 60,
  maxAttempts: 5,
  startsPerHour: 3,
  triesPerHour: 10,
  maxLength: 200,
} as const;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const hourAgo = (now: Date) => new Date(now.getTime() - 3_600_000);
const at = (now: Date, seconds: number) => new Date(now.getTime() + seconds * 1000).toISOString();
const tooMany = () => new ApiError("rate_limited", "Too many codes asked. Try again later.", { reason: "change_too_many", retryAfterSeconds: 3600 });

const MAIL = {
  subject: { sv: "Din Movera-kod", fr: "Votre code Movera", en: "Your Movera code" },
  text: {
    sv: (code: string) => `Din Movera-kod är ${code}. Skriv den i appen för att få kvitton för dina jobbresor till den här adressen. Den gäller i 10 minuter.\n\nBad du inte om den? Då kan du strunta i det här mejlet.`,
    fr: (code: string) => `Votre code Movera est ${code}. Saisissez-le dans l’application pour recevoir les reçus de vos trajets professionnels à cette adresse. Il est valable 10 minutes.\n\nVous ne l’avez pas demandé ? Ignorez cet e-mail.`,
    en: (code: string) => `Your Movera code is ${code}. Enter it in the app to get your business ride receipts at this address. It is valid for 10 minutes.\n\nDid not ask for it? Ignore this e-mail.`,
  },
} as const;

/** The verified work address the receipts go to, or null (nothing verified yet; a pending code is not an address). */
export async function businessReceiptAddressForRider(ex: Executor, riderId: string): Promise<string | null> {
  const row = await ex.selectFrom("rider_business_receipt_emails").select("email").where("rider_id", "=", riderId).executeTakeFirst();
  return row?.email ?? null;
}

/** GET /rider/business-receipt-email: the verified address and the open code, each or null. */
export async function workEmailState(ex: Executor, riderId: string, now: Date) {
  const verified = await ex.selectFrom("rider_business_receipt_emails").select(["email", "verified_at"]).where("rider_id", "=", riderId).executeTakeFirst();
  const open = await ex
    .selectFrom("rider_business_receipt_email_challenges")
    .select(["challenge_id", "email", "expires_at", "created_at"])
    .where("rider_id", "=", riderId)
    .where("expires_at", ">", now)
    .orderBy("created_at", "desc")
    .limit(1)
    .executeTakeFirst();
  return {
    verified: verified ? { email: verified.email, verifiedAt: verified.verified_at.toISOString() } : null,
    pending: open ? { challengeId: open.challenge_id, email: open.email, expiresAt: open.expires_at.toISOString(), resendAt: at(open.created_at, WORK_EMAIL.resendAfterSeconds) } : null,
  };
}

/** Counted under the rider lock and the address lock: the 3 sent (or sending) and the 10 tries, for the rider and the address. */
async function startsLeft(trx: Trx, riderId: string, addressSha: string, now: Date): Promise<void> {
  for (const [col, value] of [["rider_id", riderId], ["email_sha256", addressSha]] as const) {
    const counts = await trx
      .selectFrom("rider_business_receipt_email_challenges")
      .select((eb) => [eb.fn.countAll<string>().as("tries"), eb.fn.count<string>(eb.case().when("delivery", "in", ["sent", "sending"]).then(1).end()).as("sent")])
      .where(col, "=", value)
      .where("created_at", ">", hourAgo(now))
      .executeTakeFirstOrThrow();
    if (Number(counts.sent) >= WORK_EMAIL.startsPerHour || Number(counts.tries) >= WORK_EMAIL.triesPerHour) throw tooMany();
  }
}

/** POST /rider/business-receipt-email/start: a new code to the address (also Resend and Change). */
export async function startWorkEmail(db: Db, riderId: string, email: string, now: Date, sender?: EmailSender) {
  const value = email.trim().toLowerCase();
  if (!EMAIL.test(value) || value.length > WORK_EMAIL.maxLength) throw badRequest("The e-mail is not valid.", "invalid_email");
  const addressSha = sha(value);
  const challengeId = `bre_${randomBytes(12).toString("hex")}`;
  const code = String(randomInt(0, 10 ** WORK_EMAIL.codeLength)).padStart(WORK_EMAIL.codeLength, "0");
  const expiresAt = new Date(now.getTime() + WORK_EMAIL.expiresSeconds * 1000);
  // One transaction under a per-rider lock and a per-address lock (always in this order): parallel starts queue, so the
  // limits are strict also across server copies. The new row is 'sending' and holds one of the 3 places until the send ends.
  await db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`work_email_rider:${riderId}`}))`.execute(trx);
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`work_email_address:${addressSha}`}))`.execute(trx);
    // A new code for the same address only 60 s after the last one (before the counts: a refused try uses no place).
    const last = await trx.selectFrom("rider_business_receipt_email_challenges").select("created_at").where("rider_id", "=", riderId).where("email_sha256", "=", addressSha).orderBy("created_at", "desc").limit(1).executeTakeFirst();
    if (last !== undefined) {
      const waited = (now.getTime() - last.created_at.getTime()) / 1000;
      if (waited < WORK_EMAIL.resendAfterSeconds) {
        throw new ApiError("rate_limited", "Wait a moment before asking for a new code.", { reason: "otp_resend_too_soon", retryAfterSeconds: Math.max(1, Math.ceil(WORK_EMAIL.resendAfterSeconds - waited)) });
      }
    }
    // Fable D5-1 fix 1: wrong tries of the last hour carry over to a new code; a rider already at the maximum gets no new
    // code at all (nothing stored, nothing sent) until the newest code that reached it leaves the one-hour window.
    const earlier = await trx.selectFrom("rider_business_receipt_email_challenges").select((eb) => eb.fn.coalesce(eb.fn.max("attempts"), eb.val(0)).as("n")).where("rider_id", "=", riderId).where("created_at", ">", hourAgo(now)).executeTakeFirstOrThrow();
    if (Number(earlier.n) >= WORK_EMAIL.maxAttempts) {
      const lockedBy = await trx.selectFrom("rider_business_receipt_email_challenges").select((eb) => eb.fn.max("created_at").as("at")).where("rider_id", "=", riderId).where("created_at", ">", hourAgo(now)).where("attempts", ">=", WORK_EMAIL.maxAttempts).executeTakeFirstOrThrow();
      const until = (lockedBy.at as Date).getTime() + 3_600_000;
      throw new ApiError("rate_limited", "Too many wrong codes. Try again later.", { reason: "otp_too_many_attempts", retryAfterSeconds: Math.max(1, Math.ceil((until - now.getTime()) / 1000)) });
    }
    await startsLeft(trx, riderId, addressSha, now);
    // Fable D5-1 fix 2: a typed address is kept only as long as the limits need it (24 hours is far beyond the hour).
    await trx.deleteFrom("rider_business_receipt_email_challenges").where("rider_id", "=", riderId).where("created_at", "<", new Date(now.getTime() - 24 * 3_600_000)).execute();
    await trx.updateTable("rider_business_receipt_email_challenges").set({ expires_at: now }).where("rider_id", "=", riderId).where("expires_at", ">", now).execute();
    await trx
      .insertInto("rider_business_receipt_email_challenges")
      .values({ challenge_id: challengeId, rider_id: riderId, email: value, email_sha256: addressSha, code_sha256: sha(`${challengeId}:${code}`), attempts: Number(earlier.n), delivery: "sending", expires_at: expiresAt, created_at: now })
      .execute();
  });
  let delivery: "sent" | "pending_provider" = "pending_provider";
  try {
    if (sender !== undefined) {
      const lang = await noticeLanguage(db, { actor: "rider", id: riderId });
      // A sender that throws counts as a failed send (never a server error, never 'sent').
      const outcome = await sender.send({ to: value, subject: MAIL.subject[lang], text: MAIL.text[lang](code) }).catch(() => ({ accepted: false }));
      if (outcome.accepted) delivery = "sent";
    }
  } finally {
    // Only a start whose e-mail the service accepted keeps one of the 3 places; the row still counts toward the 10.
    await db.updateTable("rider_business_receipt_email_challenges").set({ delivery }).where("challenge_id", "=", challengeId).execute();
  }
  return { challengeId, expiresAt: expiresAt.toISOString(), resendAt: at(now, WORK_EMAIL.resendAfterSeconds), delivery };
}

/** POST /rider/business-receipt-email/verify: the right code makes the address the verified one (replacing the old). */
export async function verifyWorkEmail(db: Db, riderId: string, input: { challengeId: string; code: string }, now: Date) {
  const outcome = await db.transaction().execute(async (trx) => {
    const c = await trx.selectFrom("rider_business_receipt_email_challenges").selectAll().where("challenge_id", "=", input.challengeId).forUpdate().executeTakeFirst();
    if (!c || c.rider_id !== riderId) return badRequest("This code is not active. Ask for a new one.", "invalid_email_challenge");
    if (c.expires_at.getTime() <= now.getTime()) return new ApiError("otp_expired", "The code expired. Ask for a new one.");
    if (c.attempts >= WORK_EMAIL.maxAttempts) return new ApiError("rate_limited", "Too many wrong codes. Ask for a new code.", { reason: "otp_too_many_attempts", retryAfterSeconds: WORK_EMAIL.resendAfterSeconds });
    if (!same(c.code_sha256, sha(`${c.challenge_id}:${input.code}`))) {
      await trx.updateTable("rider_business_receipt_email_challenges").set({ attempts: c.attempts + 1 }).where("challenge_id", "=", c.challenge_id).execute();
      return badRequest("That code is not right.", "invalid_otp_code");
    }
    await trx.updateTable("rider_business_receipt_email_challenges").set({ expires_at: now }).where("challenge_id", "=", c.challenge_id).execute();
    // Fable D5-1 fix 2: the rider's codes for OTHER addresses (typos, someone else's) go once the limits no longer count
    // them (outside the hour); rows inside the hour stay so no limit is reset.
    await trx.deleteFrom("rider_business_receipt_email_challenges").where("rider_id", "=", riderId).where("email_sha256", "!=", c.email_sha256).where("created_at", "<=", hourAgo(now)).execute();
    await trx
      .insertInto("rider_business_receipt_emails")
      .values({ rider_id: riderId, email: c.email, verified_at: now, updated_at: now })
      .onConflict((oc) => oc.column("rider_id").doUpdateSet({ email: c.email, verified_at: now, updated_at: now }))
      .execute();
    return { email: c.email, verifiedAt: now.toISOString() };
  });
  if (outcome instanceof ApiError) throw outcome;
  return outcome;
}

/** GET /admin/riders/:riderId/business-receipt-email (riders.read): read only, masked like the rider's own e-mail. */
export async function adminWorkEmail(ex: Executor, who: Principal, riderId: string) {
  const zones = zonesOf(who);
  let q = ex.selectFrom("riders").select("rider_id").where("rider_id", "=", riderId);
  if (zones) q = q.where(riderInZones(zones));
  if (!(await q.executeTakeFirst())) {
    const exists = await ex.selectFrom("riders").select("rider_id").where("rider_id", "=", riderId).executeTakeFirst();
    if (!exists) throw notFound("No such rider.", "rider_not_found");
    throw new ApiError("forbidden", "This rider has not ridden in your zones.", { reason: "zone_out_of_scope" });
  }
  const row = await ex.selectFrom("rider_business_receipt_emails").select(["email", "verified_at"]).where("rider_id", "=", riderId).executeTakeFirst();
  if (!row) return { riderId, status: "none" as const, email: null, verifiedAt: null };
  const base = { riderId, status: "verified" as const, verifiedAt: row.verified_at.toISOString() };
  return adminMasksRiders(who) ? { ...base, email: maskEmail(row.email), sensitiveMasked: true as const } : { ...base, email: row.email };
}
