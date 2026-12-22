import { createHash, randomInt } from "node:crypto";
import { sql } from "kysely";
import { audit } from "../admin/audit.js";
import { adminCoversZone, type Principal } from "../auth/guard.js";
import type { Db, Executor, Trx } from "../db/db.js";
import { sniffMediaType } from "../documents/service.js";
import { ONBOARDING } from "../drivers/onboardingRules.js";
import { onboardingSettings, typeInfo } from "../drivers/onboardingSettings.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { hasStoredAnswer, runIdempotent, type IdempotencyRequest } from "../http/idempotency.js";
import { newId } from "../ids.js";
import { adminCoversCountry } from "../legal/service.js";
import type { Frame, IdentityProvider, Judgement } from "./provider.js";
import { CHALLENGE_SECONDS, FRAMES, INFO_SESSION, MAX_FAILURES, MAX_STARTS_PER_DAY, PROFILE_PHOTO, REASON, STEPS, type IdentityDatabase, type IdentityResult, type IdentityReview, type IdentitySetting, type ReviewReason, type SessionFinished, type SessionStarted, type Step } from "./words.js";

/**
 * "Verify your identity" (job 33 package 2). The server asks four turns in an order it picks; the phone sends a few small
 * frames within a minute; the judge says what it sees. ready = the scan is ready and a PERSON approves info_session with
 * today's mark, beside the ID: the machine alone never approves at sign-up and never refuses a driver for good. The third
 * failure, or a phone that cannot prove it runs our app, goes to support. An admin's mark (approved or rejected) is the
 * answer to both: only what happened after it counts, and every check started before it is closed. The judge is always
 * asked outside the database transaction. The frames live in memory for the length of the request; only a hash of them is kept, in
 * the Idempotency-Key row (a day).
 */
export type IdentityContext = { db: Db; provider: IdentityProvider | null; now: () => Date; warn: (message: string) => void };

const PROVIDER_TIMEOUT_MS = 10_000;
const DAY_MS = 86_400_000;

/** The same connection or transaction, with the two tables of words.ts in its types. */
const tables = (ex: Executor) => ex.withTables<Pick<IdentityDatabase, "identity_check_settings" | "identity_sessions">>();

const off = () => new ApiError("forbidden", "The identity check is not on in your country.", { reason: REASON.off });
const conflict = (message: string, reason: string) => new ApiError("conflict", message, { reason });
const noAnswer = () => new ApiError("unavailable", "The identity check gave no answer. Try again.", { reason: REASON.noAnswer });

/* ---------------------------------------------------------------- the switch */

/** The switch alone, before a request body is read. */
export const assertCheckOn = async (ctx: IdentityContext, driverId: string): Promise<void> => void (await driverWithCheckOn(ctx.db, ctx.provider, driverId));

/** The driver, when the check is on for him: a provider, his country's switch, and info_session marked by an admin there. */
async function driverWithCheckOn(ex: Executor, provider: IdentityProvider | null, driverId: string): Promise<{ provider: IdentityProvider }> {
  if (provider === null) throw off();
  const driver = await ex.selectFrom("drivers").select("country").where("driver_id", "=", driverId).executeTakeFirst();
  if (!driver?.country) throw off();
  const setting = await tables(ex).selectFrom("identity_check_settings").select("enabled").where("country", "=", driver.country).executeTakeFirst();
  if (setting?.enabled !== true) throw off();
  if (typeInfo(await onboardingSettings(ex, driver.country), INFO_SESSION)?.kind !== "admin_check") throw off();
  return { provider };
}

const COUNTRIES = Object.keys(ONBOARDING.countries);

/** GET /admin/identity/settings: every country in the admin's scope; no row = off. */
export async function listSettings(ctx: IdentityContext, who: Principal): Promise<{ items: IdentitySetting[] }> {
  const rows = new Map((await tables(ctx.db).selectFrom("identity_check_settings").selectAll().execute()).map((r) => [r.country, r]));
  const items: IdentitySetting[] = [];
  for (const country of COUNTRIES) {
    if (!(await adminCoversCountry(ctx.db, who.zones, country))) continue;
    const row = rows.get(country);
    items.push({ country, enabled: row?.enabled ?? false, providerConnected: ctx.provider !== null, updatedAt: row?.updated_at.toISOString() ?? null, updatedBy: row?.updated_by ?? null });
  }
  return { items };
}

/** The country exists and is in the admin's scope; checked before the body and before a stored answer. */
export async function assertCountry(ex: Executor, who: Principal, country: string): Promise<void> {
  if (!COUNTRIES.includes(country)) throw notFound("No such country.", "country_not_found");
  if (!(await adminCoversCountry(ex, who.zones, country))) throw new ApiError("forbidden", "This country is outside your zones.", { reason: "zone_out_of_scope" });
}

/** PUT /admin/identity/settings/{country}: never on without a provider. */
export async function saveSetting(trx: Trx, ctx: IdentityContext, who: Principal, country: string, enabled: boolean): Promise<IdentitySetting> {
  if (enabled && ctx.provider === null) throw conflict("No identity provider is connected yet.", REASON.noProvider);
  const now = ctx.now();
  const before = await tables(trx).selectFrom("identity_check_settings").select("enabled").where("country", "=", country).forUpdate().executeTakeFirst();
  const values = { enabled, updated_at: now, updated_by: who.subjectId };
  await tables(trx).insertInto("identity_check_settings").values({ country, ...values }).onConflict((c) => c.column("country").doUpdateSet(values)).execute();
  await audit(trx, { adminId: who.subjectId, action: "identity.setting", targetType: "country", targetId: country, detail: { before: before?.enabled ?? false, after: enabled }, at: now });
  return { country, enabled, providerConnected: ctx.provider !== null, updatedAt: now.toISOString(), updatedBy: who.subjectId };
}

/* ---------------------------------------------------------------- where the driver stands */

type Standing = { approved: boolean; answeredAt: Date | null; failures: number; withSupport: boolean; ready: boolean };

async function standingOf(ex: Executor, driverId: string): Promise<Standing> {
  const info = await ex.selectFrom("documents").select(["status", "reviewed_at"]).where("owner_kind", "=", "driver").where("owner_id", "=", driverId).where("type", "=", INFO_SESSION).executeTakeFirst();
  const answeredAt = info?.reviewed_at ?? null;
  let q = tables(ex).selectFrom("identity_sessions").select("result").where("driver_id", "=", driverId).where("result", "is not", null);
  if (answeredAt !== null) q = q.where("finished_at", ">", answeredAt);
  const results = (await q.execute()).map((s) => s.result);
  return { approved: info?.status === "approved", answeredAt, failures: results.filter((x) => x !== "ready").length, withSupport: results.includes("sent_to_support"), ready: results.includes("ready") };
}

const triesLeft = (failures: number) => Math.max(0, MAX_FAILURES - failures);

function assertNotWaiting(standing: Standing): void {
  if (standing.withSupport) throw conflict("Support is looking at your identity check.", REASON.withSupport);
  if (standing.ready) throw conflict("Your scan is waiting for Movera.", REASON.waiting);
}
function assertMayStart(standing: Standing): void {
  if (standing.approved) throw conflict("Your identity is already verified.", REASON.alreadyDone);
  assertNotWaiting(standing);
}

/** An open check: closed by support's answer, and no way around support. */
function assertStillOpen(standing: Standing, startedAt: Date): void {
  assertNotWaiting(standing);
  if (standing.approved || (standing.answeredAt !== null && startedAt < standing.answeredAt)) throw conflict("This check is closed.", REASON.closed);
}

/** One check of a driver at a time decides. NO KEY: rows that point at the driver can still be written meanwhile. */
const lockDriver = (trx: Trx, driverId: string) => trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", driverId).forNoKeyUpdate().executeTakeFirst();

/** Asks the provider. Its error text may name a person or a score, so it is dropped here, never logged or passed on. */
async function ask<T>(ctx: IdentityContext, question: Promise<T>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([question, new Promise<null>((done) => (timer = setTimeout(() => done(null), PROVIDER_TIMEOUT_MS)))]);
  } catch {
    ctx.warn("identity: the provider gave no answer");
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------------------------------------------------------- the driver's two calls */

async function assertStartsLeft(ex: Executor, driverId: string, now: Date): Promise<void> {
  const { n } = await tables(ex).selectFrom("identity_sessions").select((eb) => eb.fn.countAll<string>().as("n")).where("driver_id", "=", driverId).where("created_at", ">", new Date(now.getTime() - DAY_MS)).executeTakeFirstOrThrow();
  if (Number(n) >= MAX_STARTS_PER_DAY) throw new ApiError("rate_limited", "Too many identity checks today. Try again tomorrow.", { reason: REASON.tooMany });
}

/** The four turns in a random order (Fisher-Yates with the system's random numbers). */
function randomSteps(): Step[] {
  const steps: Step[] = [...STEPS];
  for (let i = steps.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [steps[i], steps[j]] = [steps[j]!, steps[i]!];
  }
  return steps;
}

/** POST /driver/identity/sessions */
export async function startSession(ctx: IdentityContext, request: IdempotencyRequest): Promise<SessionStarted> {
  const driverId = request.subjectId;
  const { provider } = await driverWithCheckOn(ctx.db, ctx.provider, driverId);
  const sessionId = newId("idv", ctx.now().getTime());
  const steps = randomSteps();
  let opened: { providerSessionId: string } | null = null;
  if (!(await hasStoredAnswer(ctx.db, request))) {
    // Before the provider is asked (it may cost money); decided again under the lock.
    assertMayStart(await standingOf(ctx.db, driverId));
    await assertStartsLeft(ctx.db, driverId, ctx.now());
    opened = await ask(ctx, provider.startChallenge({ sessionId, steps }));
    if (opened === null) throw noAnswer();
  }
  const { body } = await runIdempotent<SessionStarted>(ctx.db, request, async (trx) => {
    if (opened === null) throw noAnswer();
    await lockDriver(trx, driverId);
    const standing = await standingOf(trx, driverId);
    assertMayStart(standing);
    const now = ctx.now();
    await assertStartsLeft(trx, driverId, now);
    const expiresAt = new Date(now.getTime() + CHALLENGE_SECONDS * 1000);
    await tables(trx).insertInto("identity_sessions").values({ session_id: sessionId, driver_id: driverId, provider: provider.name, provider_session_id: opened.providerSessionId, steps, created_at: now, expires_at: expiresAt }).execute();
    return { status: 201, body: { sessionId, provider: provider.name, providerSessionId: opened.providerSessionId, steps, expiresAt: expiresAt.toISOString(), triesLeft: triesLeft(standing.failures) } };
  });
  return body;
}

async function loadSession(ex: Executor, driverId: string, sessionId: string) {
  const row = await tables(ex).selectFrom("identity_sessions").selectAll().where("session_id", "=", sessionId).where("driver_id", "=", driverId).executeTakeFirst();
  if (row === undefined) throw notFound("No such identity check.", REASON.notFound);
  return row;
}

/** 4 to 6 real JPEGs of at most 200 KB; anything else is a mistake of the app, not a failed try. */
function assertFrames(frames: readonly Frame[]): void {
  const fine = frames.length >= FRAMES.min && frames.length <= FRAMES.max && frames.every((f) => f.bytes.length <= FRAMES.maxBytes && sniffMediaType(f.bytes) === "image/jpeg");
  if (!fine) throw badRequest("Send 4 to 6 JPEG frames of at most 200 KB.", REASON.frames);
}

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

type Verdict = { result: IdentityResult; reason: ReviewReason | null; photoMismatch: boolean };

/** The rules, over what the judge saw. `null` = the phone sent no attestation, so nobody was asked. */
function verdictOf(seen: Extract<Judgement, { answered: true }> | null, asked: readonly Step[], failuresBefore: number): Verdict {
  if (seen === null || !seen.attested) return { result: "sent_to_support", reason: "no_attestation", photoMismatch: false };
  const inOrder = seen.turns.length === asked.length && seen.turns.every((turn, i) => turn === asked[i]);
  if (inOrder && seen.live && seen.sameFace && seen.idPhoto === "match") return { result: "ready", reason: "scan_ready", photoMismatch: seen.profilePhoto === "mismatch" };
  return failuresBefore + 1 >= MAX_FAILURES ? { result: "sent_to_support", reason: "three_failures", photoMismatch: false } : { result: "retry", reason: null, photoMismatch: false };
}

const used = () => conflict("This check was already used.", REASON.used);

/** One statement, so of any number of uploads at the same moment exactly one goes to the judge. */
async function claim(ctx: IdentityContext, sessionId: string): Promise<boolean> {
  const row = await tables(ctx.db).updateTable("identity_sessions").set({ judging_at: ctx.now() }).where("session_id", "=", sessionId).where("result", "is", null).where("judging_at", "is", null).returning("session_id").executeTakeFirst();
  return row !== undefined;
}

/** POST /driver/identity/sessions/{id}/finish. A check works once: only the same key hears its answer again. */
export async function finishSession(ctx: IdentityContext, call: IdempotencyRequest, sessionId: string, sent: { frames: Frame[]; attestation: string | null }): Promise<SessionFinished> {
  const driverId = call.subjectId;
  const { provider } = await driverWithCheckOn(ctx.db, ctx.provider, driverId);
  const open = await loadSession(ctx.db, driverId, sessionId);
  assertFrames(sent.frames);
  // The key is bound to hashes: neither a frame nor the token is written down.
  const request = { ...call, body: { attestation: sent.attestation === null ? null : sha256(sent.attestation), frames: sent.frames.map((f) => ({ step: f.step, sha256: sha256(f.bytes) })) } };
  let judgement: Judgement | null = null;
  if (!(await hasStoredAnswer(ctx.db, request))) {
    if (open.result !== null) throw used();
    assertStillOpen(await standingOf(ctx.db, driverId), open.created_at);
    if (ctx.now() > open.expires_at) throw conflict("The time for this check is over. Start again.", REASON.expired);
    if (!(await claim(ctx, sessionId))) {
      // The first upload with this same key may have been decided a moment ago: then its answer is given again below.
      if (!(await hasStoredAnswer(ctx.db, request))) throw used();
    } else if (sent.attestation !== null) {
      judgement = await ask(ctx, provider.judge({ providerSessionId: open.provider_session_id, sessionId, steps: open.steps, frames: sent.frames, attestation: sent.attestation }));
      // Nobody judged it, so the same check may be sent again until its minute is over.
      if (!judgement?.answered) {
        await tables(ctx.db).updateTable("identity_sessions").set({ judging_at: null }).where("session_id", "=", sessionId).where("result", "is", null).execute();
        throw noAnswer();
      }
    }
  }
  const { body } = await runIdempotent<SessionFinished>(ctx.db, request, async (trx) => {
    await lockDriver(trx, driverId);
    // Turned off while the judge was asked: nothing is decided any more.
    await driverWithCheckOn(trx, ctx.provider, driverId);
    const session = await loadSession(trx, driverId, sessionId);
    if (session.result !== null) throw used();
    const standing = await standingOf(trx, driverId);
    assertStillOpen(standing, session.created_at);
    // Never decided without the judge (only a missing attestation needs none).
    if (sent.attestation !== null && !judgement?.answered) throw noAnswer();
    const { result, reason, photoMismatch } = verdictOf(judgement?.answered ? judgement : null, session.steps, standing.failures);
    const now = ctx.now();
    const photoToReview = photoMismatch && (await photoBackToReview(trx, driverId, now));
    await tables(trx).updateTable("identity_sessions").set({ result, review_reason: reason, photo_to_review: photoToReview, finished_at: now }).where("session_id", "=", sessionId).execute();
    const left = result === "sent_to_support" ? 0 : triesLeft(standing.failures + (result === "retry" ? 1 : 0));
    return { status: 200, body: { sessionId, result, triesLeft: left, ...(photoToReview ? { profilePhoto: "in_review" as const } : {}) } };
  });
  return body;
}

/** An approved profile photo that is not the same face waits for an admin again; any other state stays as it is. */
async function photoBackToReview(trx: Trx, driverId: string, now: Date): Promise<boolean> {
  const photo = await trx.updateTable("documents")
    .set({ status: "in_review", reviewed_at: null, reviewed_by: null, review_note: null, version: sql<number>`version + 1`, updated_at: now })
    .where("owner_kind", "=", "driver").where("owner_id", "=", driverId).where("type", "=", PROFILE_PHOTO).where("status", "=", "approved")
    .returning("document_id").executeTakeFirst();
  if (photo === undefined) return false;
  const driver = await trx.selectFrom("drivers").select("zone_ids").where("driver_id", "=", driverId).executeTakeFirst();
  await audit(trx, { adminId: null, action: "identity.photo_to_review", targetType: "document", targetId: photo.document_id, zoneId: driver?.zone_ids[0] ?? null, detail: { driverId, type: PROFILE_PHOTO, from: "approved", to: "in_review" }, at: now });
  return true;
}

/* ---------------------------------------------------------------- the staff's list */

/**
 * GET /admin/identity/reviews: the scans waiting for a person (ready, or sent to support), oldest first, of the countries where the check is on.
 * Staff answer with today's mark (POST /admin/drivers/{id}/documents/info_session/check), which takes him off it.
 */
export async function listReviews(ctx: IdentityContext, who: Principal, input: { cursor?: string | undefined; limit: number }): Promise<{ items: IdentityReview[]; nextCursor: string | null }> {
  const on = ctx.provider === null ? [] : (await tables(ctx.db).selectFrom("identity_check_settings").select("country").where("enabled", "=", true).execute()).map((r) => r.country);
  if (on.length === 0) throw new ApiError("forbidden", "The identity check is not on in any country.", { reason: REASON.off });
  let q = tables(ctx.db).selectFrom("identity_sessions as s").innerJoin("drivers as d", "d.driver_id", "s.driver_id")
    .leftJoin("documents as i", (j) => j.onRef("i.owner_id", "=", "s.driver_id").on("i.owner_kind", "=", "driver").on("i.type", "=", INFO_SESSION))
    .select(["s.session_id", "s.driver_id", "s.finished_at", "s.review_reason", "d.country"])
    .where("s.review_reason", "is not", null).where("d.country", "in", on)
    .where((eb) => eb.or([eb("i.reviewed_at", "is", null), eb("s.finished_at", ">", eb.ref("i.reviewed_at"))]));
  if (!adminCoversZone(who, "*")) q = q.where(sql<boolean>`d.zone_ids && ${who.zones}::text[]`);
  if (input.cursor !== undefined) q = q.where("s.session_id", ">", input.cursor);
  const rows = await q.orderBy("s.session_id").limit(input.limit + 1).execute();
  const page = rows.slice(0, input.limit);
  return {
    items: page.map((r) => ({ sessionId: r.session_id, driverId: r.driver_id, country: r.country, reason: r.review_reason!, at: r.finished_at!.toISOString() })),
    nextCursor: rows.length > input.limit ? page[page.length - 1]!.session_id : null,
  };
}
