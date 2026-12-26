import { noteContactChange } from "../drivers/contactChanges.js";
import { sessionsRevoked } from "./sessionCache.js";
import { revokeKeptBiometricOnChange } from "./biometric.js";
import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { sql } from "kysely";
import { contract } from "../contract/contract.js";
import type { Db, Executor, Trx } from "../db/db.js";
import type { EmailSender } from "../email/resend.js";
import { emailTakenByOther } from "./emailTaken.js";
import { ApiError, badRequest } from "../http/errors.js";
import { newId } from "../ids.js";
import { notify } from "../notifications/service.js";
import { noticeLanguage, TEXT_LANGUAGE, textLanguage } from "../notifications/noticeLanguage.js";
import { OTP, PHONE, checkCodeShape, otpCodeMatches, requestOtp, silentSmsWait, type AuthDeps, type ClientInfo } from "./service.js";

/**
 * v0.18.14 (owner 2026-11-02, decisions/driver-g1.md "Phone number change" / "E-mail change"): a driver or rider changes
 * his phone number or e-mail himself. New value → a code is sent to it → the code saves it; the account, documents and
 * history stay. Checker round (MED 3–6):
 * - only within RECENT_SIGN_IN_MS of signing in on this phone (403 reauth_required: sign in again first);
 * - at most STARTS_PER_HOUR starts per account and kind (429 rate_limited reason change_too_many);
 * - a number / address that already has an account (rider or driver) gets the same "code sent" answer and no code, so the
 *   answer never tells whether someone uses it; the verify then fails like a wrong session;
 * - wrong-code attempts count over the hour, a restart never resets them;
 * - after the change: a notice to the OLD number / OLD address (recorded as pending until an SMS / e-mail provider is
 *   connected), an in-app notice, and every other session of the account ends.
 * G30 + G30b (contract v0.18.76, contract.json#emailVerified; owner 2026-11-12 Q1–Q6, S1; supervisor round 3):
 * - the verify saves the address lower-cased with email_verified_at = now and answers { email, emailVerifiedAt };
 * - the account's own current address may be verified: no 10-minute rule, no change notice, no session ends;
 * - only an address VERIFIED on another account of the SAME app gets the silent answer (an unchecked copy never blocks;
 *   the same person may use it on his rider and his driver account); the first of two verifies wins;
 * - the code goes out through the e-mail service; delivery is 'sent' only when it accepted the e-mail, and only such a
 *   start counts toward the 3 per hour (a refused or failed send is 'pending_provider' and is not counted).
 * - owner answer F3: besides, at most EMAIL_TRIES_PER_HOUR (10) starts per hour, counting every start.
 * G30 fix round (supervisor F2, F4): the silent answer stores a never-sent challenge and takes as long as the last real
 * send, so neither a wrong-code answer nor the answer time tells that another account has the address. F5: parallel starts
 * of one account queue on a per-account lock while counted and stored, and a running send holds its accepted place.
 */

type Who = { actor: "rider" | "driver"; subjectId: string; sessionId: string };
export const RECENT_SIGN_IN_MS = 10 * 60_000;
export const STARTS_PER_HOUR = 3;
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const table = (actor: Who["actor"]) => (actor === "rider" ? "riders" : "drivers");
const idCol = (actor: Who["actor"]) => (actor === "rider" ? "rider_id" : "driver_id");
const hourAgo = (now: Date) => new Date(now.getTime() - 3_600_000);

export async function recentSignIn(ex: Executor, who: Who, now: Date): Promise<void> {
  const session = await ex.selectFrom("auth_sessions").select("created_at").where("session_id", "=", who.sessionId).executeTakeFirst();
  if (!session || now.getTime() - session.created_at.getTime() > RECENT_SIGN_IN_MS) {
    throw new ApiError("forbidden", "Sign in again on this phone, then change it within 10 minutes.", { reason: "reauth_required" });
  }
}
/**
 * The e-mail start limits per account and hour, both 429 change_too_many. acceptedPerHour: starts whose code e-mail the
 * service accepted (rows in account_change_starts) plus starts whose send is still running (email_changes.delivery
 * 'sending', a reserved place). allTriesPerHour (supervisor G30 F3, owner 2026-11-12: "at most 10 per hour, counting every
 * start"; contract v0.18.77 emailVerified.delivery): every start, sent, refused / failed send or the silent answer (each
 * stores an email_changes row); null = no such cap. For e-mail both are counted under the per-account start lock
 * (startEmailChange, supervisor G30 F5), so parallel starts cannot pass them.
 */
/** v0.18.165 (owner 2026-11-25 "Mail 90 s"): the account e-mail change code's own life and resend wait (contract auth.emailCode). */
export const EMAIL_CODE = (contract as unknown as { auth: { emailCode: { expiresSeconds: number; retryAfterSeconds: number } } }).auth.emailCode;
export const EMAIL_TRIES_PER_HOUR = 10;
export const EMAIL_LIMITS: { acceptedPerHour: number; allTriesPerHour: number | null } = { acceptedPerHour: STARTS_PER_HOUR, allTriesPerHour: EMAIL_TRIES_PER_HOUR };
const tooMany = () => new ApiError("rate_limited", "Too many changes. Try again later.", { reason: "change_too_many", retryAfterSeconds: 3600 });
async function startsLeft(ex: Executor, who: Who, kind: "phone" | "email", now: Date): Promise<void> {
  const starts = await ex.selectFrom("account_change_starts").select((eb) => eb.fn.countAll<string>().as("n")).where("actor", "=", who.actor).where("subject_id", "=", who.subjectId).where("kind", "=", kind).where("at", ">", hourAgo(now)).executeTakeFirstOrThrow();
  const sending = kind === "email" ? await ex.selectFrom("email_changes").select((eb) => eb.fn.countAll<string>().as("n")).where("actor", "=", who.actor).where("subject_id", "=", who.subjectId).where("delivery", "=", "sending").where("created_at", ">", hourAgo(now)).executeTakeFirstOrThrow() : { n: "0" };
  if (Number(starts.n) + Number(sending.n) >= (kind === "email" ? EMAIL_LIMITS.acceptedPerHour : STARTS_PER_HOUR)) throw tooMany();
  const cap = kind === "email" ? EMAIL_LIMITS.allTriesPerHour : null;
  if (cap === null) return;
  const tries = await ex.selectFrom("email_changes").select((eb) => eb.fn.countAll<string>().as("n")).where("actor", "=", who.actor).where("subject_id", "=", who.subjectId).where("created_at", ">", hourAgo(now)).executeTakeFirstOrThrow();
  if (Number(tries.n) >= cap) throw tooMany();
}
async function recordStart(ex: Executor, who: Who, kind: "phone" | "email", now: Date): Promise<void> {
  await ex.insertInto("account_change_starts").values({ actor: who.actor, subject_id: who.subjectId, kind, at: now }).execute();
}

async function phoneHasAccount(ex: Executor, phone: string): Promise<boolean> {
  const r = await ex.selectFrom("riders").select("rider_id").where("phone", "=", phone).executeTakeFirst();
  const d = await ex.selectFrom("drivers").select("driver_id").where("phone", "=", phone).executeTakeFirst();
  return r !== undefined || d !== undefined;
}
/**
 * P1 step 2d (Fable; contract accountChange "Wrong tries carry over a restart (5 per hour, auth.otp)"): the wrong codes
 * of this account's phone change codes (otp_sessions.change_subject, migration 0180) in the last hour, and when that
 * count falls below the limit again (each code's wrong tries leave the hour with it). Sign-in codes never count here.
 */
const changeSubjectOf = (who: Who) => `${who.actor}:${who.subjectId}`;
async function phoneWrongTries(ex: Executor, who: Who, now: Date, except?: string): Promise<{ wrong: number; freeAt: Date | null }> {
  let q = ex
    .selectFrom("otp_sessions")
    .select(["created_at", sql<number>`attempts - (CASE WHEN verified THEN 1 ELSE 0 END)`.as("wrong")])
    .where("change_subject", "=", changeSubjectOf(who))
    .where("created_at", ">", hourAgo(now))
    .orderBy("created_at");
  if (except) q = q.where("session_id", "!=", except);
  const rows = await q.execute();
  let wrong = rows.reduce((a, r) => a + Number(r.wrong), 0);
  if (wrong < OTP.maxAttempts) return { wrong, freeAt: null };
  for (const r of rows) {
    wrong -= Number(r.wrong);
    if (wrong < OTP.maxAttempts) return { wrong: wrong + Number(r.wrong), freeAt: new Date(new Date(r.created_at).getTime() + 3_600_000) };
  }
  return { wrong, freeAt: null };
}
const tooManyWrong = (freeAt: Date | null, now: Date) =>
  new ApiError("rate_limited", "Too many wrong codes. Try again later.", { reason: "otp_too_many_attempts", retryAfterSeconds: Math.max(1, Math.ceil(((freeAt?.getTime() ?? now.getTime() + 3_600_000) - now.getTime()) / 1000)) });

export async function startPhoneChange(deps: AuthDeps, who: Who, phone: string, client: ClientInfo, now: Date) {
  if (!PHONE.test(phone)) throw badRequest("Send the phone number in international form, e.g. +46701740674.", "invalid_phone");
  await recentSignIn(deps.db, who, now);
  // P1 step 2d: at 5 wrong codes this hour the start is refused BEFORE anything is counted or sent (no SMS, no cost),
  // with the real wait. The lock is the account's own: the same answer for every number (also one that has an account).
  // The counts and the new start are one transaction under a per-account lock, as for the e-mail start below, so the starts
  // of one account queue here and STARTS_PER_HOUR is exact (also across server copies). The lock ends with this
  // transaction, before the number is looked up or any SMS is sent.
  await deps.db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`phone_start:${changeSubjectOf(who)}`}))`.execute(trx);
    const tries = await phoneWrongTries(trx, who, now);
    if (tries.wrong >= OTP.maxAttempts) throw tooManyWrong(tries.freeAt, now);
    await startsLeft(trx, who, "phone", now);
    await recordStart(trx, who, "phone", now);
  });
  if (await phoneHasAccount(deps.db, phone)) {
    // The same answer as a sent code (no code is sent): nobody learns that this number has an account.
    // v0.18.133: nor from the answer time, now that a real code is an SMS handed to the SMS company first.
    // codeLength: what a real answer for this number would say (6 when an SMS would have gone out), so it does not tell either.
    const codeLength = await silentSmsWait(deps, phone, who.actor);
    return { requestId: newId("otp"), sessionId: newId("otp", now.getTime()), expiresAt: new Date(now.getTime() + OTP.expiresSeconds * 1000).toISOString(), retryAfterSeconds: OTP.retryAfterSeconds, codeLength };
  }
  // P1 step 2d: the code is this account's phone change code (its wrong tries count for the account). Written with the
  // code itself, so it is there also when the SMS is refused.
  return requestOtp(deps, { phone, app: who.actor, requestId: newId("otp"), changeSubject: changeSubjectOf(who) }, client);
}

export async function verifyPhoneChange(deps: AuthDeps, who: Who, input: { phone: string; sessionId: string; code: string }, now: Date) {
  checkCodeShape(input.code);
  const outcome = await deps.db.transaction().execute(async (trx) => {
    const s = await trx.selectFrom("otp_sessions").selectAll().where("session_id", "=", input.sessionId).forUpdate().executeTakeFirst();
    if (!s || s.phone !== input.phone || s.app !== who.actor || s.consumed_at !== null) return badRequest("This code is not active. Ask for a new one.", "invalid_otp_session");
    if (s.expires_at.getTime() <= now.getTime()) return new ApiError("otp_expired", "The code expired. Ask for a new one.");
    const ours = s.change_subject === changeSubjectOf(who);
    // Fable 2d N3: the account's phone change verifies queue here, so parallel wrong codes on two live change codes
    // (one per new number, at most 3 an hour) cannot each read the other's count before it is written.
    if (ours) await sql`SELECT pg_advisory_xact_lock(hashtext(${`phone_change:${changeSubjectOf(who)}`}))`.execute(trx);
    // Fable 2d N1: at the limit a new code is refused for the rest of the hour too, so the answer gives that real wait
    // ("Try again later"), not the resend wait.
    const locked = async () => (ours ? tooManyWrong((await phoneWrongTries(trx, who, now)).freeAt, now) : new ApiError("rate_limited", "Too many wrong codes. Ask for a new code.", { reason: "otp_too_many_attempts", retryAfterSeconds: OTP.retryAfterSeconds }));
    if (s.attempts >= s.max_attempts) return locked();
    // P1 step 2d: the account's wrong codes of the hour on its earlier phone change codes count too.
    const earlier = ours ? (await phoneWrongTries(trx, who, now, s.session_id)).wrong : 0;
    if (earlier + s.attempts >= OTP.maxAttempts) return locked();
    if (!otpCodeMatches(deps, s, input.code)) {
      await trx.updateTable("otp_sessions").set({ attempts: s.attempts + 1 }).where("session_id", "=", s.session_id).execute();
      // P1 step 2d (2): counted first, so the wrong code that reaches the limit (the 5th) already answers 429, as sign-in does.
      if (earlier + s.attempts + 1 >= OTP.maxAttempts) return locked();
      return badRequest("That code is not right.", "invalid_otp_code");
    }
    await trx.updateTable("otp_sessions").set({ consumed_at: now, attempts: s.attempts + 1, verified: true }).where("session_id", "=", s.session_id).execute();
    if (await phoneHasAccount(trx, input.phone)) return badRequest("This code is not active. Ask for a new one.", "invalid_otp_session");
    const before = await trx.selectFrom(table(who.actor) as "drivers").select("phone").where(idCol(who.actor) as "driver_id", "=", who.subjectId).executeTakeFirstOrThrow();
    await trx.updateTable(table(who.actor) as "drivers").set({ phone: input.phone }).where(idCol(who.actor) as "driver_id", "=", who.subjectId).execute();
    await afterChange(trx, who, "phone", before.phone, now);
    return null;
  });
  if (outcome) throw outcome;
  return { phone: input.phone };
}

type EmailStartOptions = { sender?: EmailSender | undefined; log?: ((code: string) => void) | undefined };
/**
 * G30b: whether the e-mail service took the last real code e-mail, and how long that send took. The silent answer (an
 * address verified on another account) copies the first, so 'sent' vs 'pending_provider' never tells whether someone else
 * uses the address — also while the service refuses every address but the Resend owner's (no own domain yet) — and waits
 * the second (supervisor G30 F2), so the answer time does not tell it either. Before any real send: SILENT_WAIT_DEFAULT_MS;
 * never longer than SILENT_WAIT_MAX_MS (the sender's own time-out default).
 */
const lastSend = new WeakMap<EmailSender, { accepted: boolean; ms: number }>();
export const SILENT_WAIT_DEFAULT_MS = 400;
export const SILENT_WAIT_MAX_MS = 5000;
/**
 * v0.18.165 (owner 2026-11-25 "Mail 90 s"): the e-mail code lives auth.emailCode.expiresSeconds (90 s), so the mail says
 * "90 seconds", not "2 minutes"; a life of 2 minutes or more is still said in minutes.
 */
export function lifeText(lang: "sv" | "fr" | "en", seconds: number): string {
  if (seconds < 120) return { sv: `${seconds} sekunder`, fr: `${seconds} secondes`, en: `${seconds} seconds` }[lang];
  const minutes = Math.ceil(seconds / 60);
  return { sv: `${minutes} minuter`, fr: `${minutes} minutes`, en: `${minutes} minutes` }[lang];
}
const CODE_TEXT = {
  subject: { sv: "Din Movera-kod", fr: "Votre code Movera", en: "Your Movera code" },
  text: {
    sv: (code: string, seconds: number) => `Din Movera-kod är ${code}. Den gäller i ${lifeText("sv", seconds)}.\n\nBad du inte om den? Då kan du strunta i det här mejlet.`,
    fr: (code: string, seconds: number) => `Votre code Movera est ${code}. Il est valable ${lifeText("fr", seconds)}.\n\nVous ne l’avez pas demandé ? Ignorez cet e-mail.`,
    en: (code: string, seconds: number) => `Your Movera code is ${code}. It is valid for ${lifeText("en", seconds)}.\n\nDid not ask for it? Ignore this e-mail.`,
  },
} as const;

export async function startEmailChange(db: Db, who: Who, email: string, now: Date, options: EmailStartOptions = {}) {
  const value = email.trim().toLowerCase();
  if (!EMAIL.test(value) || value.length > 200) throw badRequest("The e-mail is not valid.", "invalid_email");
  const account = await db.selectFrom(table(who.actor) as "drivers").select(["email", TEXT_LANGUAGE]).where(idCol(who.actor) as "driver_id", "=", who.subjectId).executeTakeFirst();
  // emailVerified.verifyCurrent: checking the address the account already has changes nothing, so no 10-minute rule.
  const own = account?.email != null && account.email.trim().toLowerCase() === value;
  if (!own) await recentSignIn(db, who, now);
  const challengeId = newId("emc", now.getTime());
  const expiresAt = new Date(now.getTime() + EMAIL_CODE.expiresSeconds * 1000);
  const answer = (delivery: "sent" | "pending_provider") => ({ challengeId, expiresAt: expiresAt.toISOString(), delivery });
  const taken = await emailTakenByOther(db, who.actor, who.subjectId, value);
  // Supervisor G30 F4: the silent answer stores a challenge too (a random code that is never sent), so a wrong code answers
  // invalid_otp_code either way, and it closes the open challenge like a real start. Its right code is never known; even
  // then the verify refuses the taken address (invalid_email_challenge).
  const code = String(randomInt(0, 10 ** OTP.codeLength)).padStart(OTP.codeLength, "0");
  // Supervisor G30 F5: the count, closing the open challenge and the new row are one transaction under a per-account lock,
  // so parallel starts queue here and the 10 tries per hour are strict (Rule 33: also across server copies). The new row
  // is 'sending': it holds one of the 3 accepted places until the send ends, so parallel starts cannot pass the 3 either.
  // The lock ends with this transaction, before any e-mail is sent.
  await db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`email_start:${who.actor}:${who.subjectId}`}))`.execute(trx);
    // v0.18.165 (owner "Mail 90 s"): a new code for the same address only auth.emailCode.retryAfterSeconds after the last one
    // (also after a silent start, so the wait tells nothing); before the start count, so a refused try uses no place. Another
    // address is a new start, held by the hourly limits.
    const last = await trx.selectFrom("email_changes").select("created_at").where("actor", "=", who.actor).where("subject_id", "=", who.subjectId).where("email", "=", value).orderBy("created_at", "desc").limit(1).executeTakeFirst();
    if (last !== undefined) {
      const waited = (now.getTime() - last.created_at.getTime()) / 1000;
      if (waited < EMAIL_CODE.retryAfterSeconds) {
        throw new ApiError("rate_limited", "Wait a moment before asking for a new code.", { reason: "otp_resend_too_soon", retryAfterSeconds: Math.max(1, Math.ceil(EMAIL_CODE.retryAfterSeconds - waited)) });
      }
    }
    // P1 step 2c (Fable, live bug): the wrong tries of the hour carry over (below), so a start while they are at
    // auth.otp.maxAttempts would send a code that can never work. Refused here instead, before anything is stored or sent,
    // with the real wait: until the newest locked challenge leaves the hour. The lock is the account's own, so the answer
    // is the same for every address (also one verified on another account) and comes before the silent wait.
    const locked = await trx.selectFrom("email_changes").select((eb) => eb.fn.max("created_at").as("at")).where("actor", "=", who.actor).where("subject_id", "=", who.subjectId).where("created_at", ">", hourAgo(now)).where("attempts", ">=", OTP.maxAttempts).executeTakeFirst();
    if (locked?.at) {
      const wait = Math.max(1, Math.ceil((new Date(locked.at).getTime() + 3_600_000 - now.getTime()) / 1000));
      throw new ApiError("rate_limited", "Too many wrong codes. Try again later.", { reason: "otp_too_many_attempts", retryAfterSeconds: wait });
    }
    await startsLeft(trx, who, "email", now);
    // Wrong tries of the last hour carry over to the new challenge (a restart never resets them).
    const earlier = await trx.selectFrom("email_changes").select((eb) => eb.fn.coalesce(eb.fn.max("attempts"), eb.val(0)).as("n")).where("actor", "=", who.actor).where("subject_id", "=", who.subjectId).where("created_at", ">", hourAgo(now)).executeTakeFirstOrThrow();
    await trx.updateTable("email_changes").set({ expires_at: now }).where("actor", "=", who.actor).where("subject_id", "=", who.subjectId).where("expires_at", ">", now).execute();
    await trx.insertInto("email_changes").values({ challenge_id: challengeId, actor: who.actor, subject_id: who.subjectId, email: value, code_sha256: sha(`${challengeId}:${code}`), attempts: Number(earlier.n), expires_at: expiresAt, created_at: now, delivery: "sending" }).execute();
  });
  let delivery: "sent" | "pending_provider" = "pending_provider";
  try {
    if (taken) {
      // The same answer as a real start (no e-mail): nobody learns that another account has this address.
      if (options.sender !== undefined) {
        const last = lastSend.get(options.sender);
        await new Promise((resolve) => setTimeout(resolve, Math.min(SILENT_WAIT_MAX_MS, last?.ms ?? SILENT_WAIT_DEFAULT_MS)));
        if (last?.accepted === true) delivery = "sent";
      }
    } else {
      options.log?.(code);
      if (options.sender !== undefined) {
        const lang = await noticeLanguage(db, { actor: who.actor, id: who.subjectId, language: account?.language ?? null });
        const started = performance.now();
        // A sender that throws counts as a failed send (never a server error, never 'sent').
        const outcome = await options.sender.send({ to: value, subject: CODE_TEXT.subject[lang], text: CODE_TEXT.text[lang](code, EMAIL_CODE.expiresSeconds) }).catch(() => ({ accepted: false }));
        lastSend.set(options.sender, { accepted: outcome.accepted, ms: performance.now() - started });
        if (outcome.accepted) delivery = "sent";
      }
    }
  } finally {
    // Supervisor round 3 (R2-3): only a start whose e-mail the service accepted counts toward the 3 per hour; a refused or
    // failed send gives its reserved place back (the row still counts toward the 10). One transaction: the place is never
    // counted twice nor dropped between the two writes.
    const final = delivery;
    await db.transaction().execute(async (trx) => {
      await trx.updateTable("email_changes").set({ delivery: final }).where("challenge_id", "=", challengeId).execute();
      if (final === "sent") await recordStart(trx, who, "email", now);
    });
  }
  return answer(delivery);
}

export async function verifyEmailChange(db: Db, who: Who, input: { challengeId: string; code: string }, now: Date) {
  const outcome = await db.transaction().execute(async (trx) => {
    const c = await trx.selectFrom("email_changes").selectAll().where("challenge_id", "=", input.challengeId).forUpdate().executeTakeFirst();
    if (!c || c.actor !== who.actor || c.subject_id !== who.subjectId) return badRequest("This code is not active. Ask for a new one.", "invalid_email_challenge");
    if (c.expires_at.getTime() <= now.getTime()) return new ApiError("otp_expired", "The code expired. Ask for a new one.");
    // Fable 2d N1: a new code is refused until the newest locked challenge of the hour is an hour old: that real wait.
    const locked = async () => {
      const row = await trx.selectFrom("email_changes").select((eb) => eb.fn.max("created_at").as("at")).where("actor", "=", who.actor).where("subject_id", "=", who.subjectId).where("created_at", ">", hourAgo(now)).where("attempts", ">=", OTP.maxAttempts).executeTakeFirst();
      return tooManyWrong(row?.at ? new Date(new Date(row.at).getTime() + 3_600_000) : null, now);
    };
    if (c.attempts >= OTP.maxAttempts) return locked();
    if (!same(c.code_sha256, sha(`${c.challenge_id}:${input.code}`))) {
      await trx.updateTable("email_changes").set({ attempts: c.attempts + 1 }).where("challenge_id", "=", c.challenge_id).execute();
      // P1 step 2d (2): counted first, so the wrong code that reaches the limit (the 5th) already answers 429, as sign-in does.
      if (c.attempts + 1 >= OTP.maxAttempts) return locked();
      return badRequest("That code is not right.", "invalid_otp_code");
    }
    await trx.updateTable("email_changes").set({ expires_at: now }).where("challenge_id", "=", c.challenge_id).execute();
    // emailVerified.unique: two accounts of one app verifying the same address queue here; the first wins.
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`email_verified:${who.actor}:${c.email}`}))`.execute(trx);
    if (await emailTakenByOther(trx, who.actor, who.subjectId, c.email)) return badRequest("This code is not active. Ask for a new one.", "invalid_email_challenge");
    const before = await trx.selectFrom(table(who.actor) as "drivers").select("email").where(idCol(who.actor) as "driver_id", "=", who.subjectId).forUpdate().executeTakeFirstOrThrow();
    await trx.updateTable(table(who.actor) as "drivers").set({ email: c.email, email_verified_at: now }).where(idCol(who.actor) as "driver_id", "=", who.subjectId).execute();
    // emailVerified.verifyCurrent: the address did not change → no notice to it, no email_changed, no session ends.
    if ((before.email ?? "").trim().toLowerCase() !== c.email) await afterChange(trx, who, "email", before.email, now);
    return { email: c.email, emailVerifiedAt: now.toISOString() };
  });
  if (outcome instanceof ApiError) throw outcome;
  return outcome;
}

const TEXT = {
  phone: { sv: "Ditt telefonnummer ändrades", fr: "Votre numéro de téléphone a été modifié", en: "Your phone number was changed" },
  email: { sv: "Din e-postadress ändrades", fr: "Votre adresse e-mail a été modifiée", en: "Your e-mail address was changed" },
  body: { sv: "Var det inte du? Kontakta Movera support.", fr: "Ce n’était pas vous ? Contactez l’assistance Movera.", en: "Not you? Contact Movera support." },
} as const;

/** The notice to the OLD number / address (pending until a provider sends it), the in-app notice, other sessions end. */
async function afterChange(trx: Trx, who: Who, what: "phone" | "email", old: string | null, now: Date) {
  // v0.18.281 (contract.json#driverBankDetails.recentContactChange): no typed bank for 72 hours after it.
  if (who.actor === "driver") await noteContactChange(trx, who.subjectId, what, old, now);
  const row = await trx.selectFrom(table(who.actor) as "drivers").select(["language", "app_language"]).where(idCol(who.actor) as "driver_id", "=", who.subjectId).executeTakeFirst();
  const l = row?.language === "sv" || row?.language === "fr" ? row.language : "en";
  if (old) await trx.insertInto("outbound_notices").values({ channel: what === "phone" ? "sms" : "email", to_address: old, kind: `${what}_changed`, language: l, status: "pending_provider", created_at: now, actor: who.actor, subject_id: who.subjectId }).execute();
  // v0.18.66 §87: the bell + push follow the one notice-language rule (own → country → en); the SMS / e-mail to the OLD
  // address keeps its own language rule above (supervisor answer 13, owner to review).
  const n = await noticeLanguage(trx, { actor: who.actor, id: who.subjectId, ...(row ? { language: textLanguage(row) } : {}) });
  await notify(trx, { audience: who.actor, subjectId: who.subjectId, kind: `${what}_changed`, title: TEXT[what][n], body: TEXT.body[n], data: { texts: { title: TEXT[what], body: TEXT.body } } }, now);
  const ended = await trx.updateTable("auth_sessions").set({ revoked_at: now, revoked_reason: "account_changed" }).where("actor", "=", who.actor).where("subject_id", "=", who.subjectId).where("session_id", "!=", who.sessionId).where("revoked_at", "is", null).returning("session_id").execute();
  // S4c fix 3: refused at once on every copy (session check cache).
  await sessionsRevoked(trx, ended.map((r) => r.session_id));
  // v0.18.199 (contract.json#biometricSignIn.revokedWhen): a phone kept after its sign-out loses Face ID too.
  await revokeKeptBiometricOnChange(trx, who.actor, who.subjectId, now);
}
