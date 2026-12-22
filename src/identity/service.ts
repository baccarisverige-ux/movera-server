import { sql } from "kysely";
import { audit } from "../admin/audit.js";
import { adminCoversZone, type Principal } from "../auth/guard.js";
import type { Db, Executor, Trx } from "../db/db.js";
import { checkDocument } from "../documents/service.js";
import { ONBOARDING } from "../drivers/onboardingRules.js";
import { onboardingSettings, typeInfo } from "../drivers/onboardingSettings.js";
import { ApiError, notFound } from "../http/errors.js";
import { hasStoredAnswer, runIdempotent, type IdempotencyRequest } from "../http/idempotency.js";
import { newId } from "../ids.js";
import { adminCoversCountry } from "../legal/service.js";
import type { IdentityOutcome, IdentityProvider } from "./provider.js";
import { INFO_SESSION, MAX_FAILURES, MAX_STARTS_PER_DAY, PROFILE_PHOTO, REASON, type IdentityDatabase, type IdentityReview, type IdentitySetting, type SessionFinished, type SessionStarted } from "./words.js";

/**
 * "Verify your identity" (job 33 package 2). A driver starts a check, the provider looks at the live face, the driver
 * finishes it: passed approves info_session through the same function the admin's mark uses; the third failure goes to
 * support. An admin's own mark on info_session (approved or rejected) is support's answer: only failures after it count,
 * and every check started before it is closed. The provider is always asked outside the database transaction.
 */
export type IdentityContext = { db: Db; provider: IdentityProvider | null; now: () => Date; warn: (message: string) => void };

const PROVIDER_TIMEOUT_MS = 10_000;
/** Who approves: written on the document as "system", and in the audit without an admin. */
const SYSTEM = { subjectId: "system", zones: ["*"] };
const DAY_MS = 86_400_000;

/** The same connection or transaction, with the two tables of words.ts in its types. */
const tables = (ex: Executor) => ex.withTables<Pick<IdentityDatabase, "identity_check_settings" | "identity_sessions">>();

const off = () => new ApiError("forbidden", "The identity check is not on in your country.", { reason: REASON.off });
const conflict = (message: string, reason: string) => new ApiError("conflict", message, { reason });
const noAnswer = () => new ApiError("unavailable", "The identity check gave no answer. Try again.", { reason: REASON.noAnswer });

/* ---------------------------------------------------------------- the switch */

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

type Standing = { approved: boolean; answeredAt: Date | null; failures: number; withSupport: boolean };

async function standingOf(ex: Executor, driverId: string): Promise<Standing> {
  const info = await ex.selectFrom("documents").select(["status", "reviewed_at"]).where("owner_kind", "=", "driver").where("owner_id", "=", driverId).where("type", "=", INFO_SESSION).executeTakeFirst();
  const answeredAt = info?.reviewed_at ?? null;
  let q = tables(ex).selectFrom("identity_sessions").select("result").where("driver_id", "=", driverId).where("result", "in", ["retry", "sent_to_support"]);
  if (answeredAt !== null) q = q.where("finished_at", ">", answeredAt);
  const failed = await q.execute();
  return { approved: info?.status === "approved", answeredAt, failures: failed.length, withSupport: failed.some((s) => s.result === "sent_to_support") };
}

const triesLeft = (failures: number) => Math.max(0, MAX_FAILURES - failures);

function assertMayStart(standing: Standing): void {
  if (standing.approved) throw conflict("Your identity is already verified.", REASON.alreadyDone);
  if (standing.withSupport) throw conflict("Support is looking at your identity check.", REASON.withSupport);
}

/** An open check: closed by support's answer, and no way around support. */
function assertStillOpen(standing: Standing, startedAt: Date): void {
  if (standing.withSupport) throw conflict("Support is looking at your identity check.", REASON.withSupport);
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

/** POST /driver/identity/sessions */
export async function startSession(ctx: IdentityContext, request: IdempotencyRequest): Promise<SessionStarted> {
  const driverId = request.subjectId;
  const { provider } = await driverWithCheckOn(ctx.db, ctx.provider, driverId);
  let opened: { providerSessionId: string } | null = null;
  if (!(await hasStoredAnswer(ctx.db, request))) {
    // Before the provider is asked (it costs money); decided again under the lock.
    assertMayStart(await standingOf(ctx.db, driverId));
    await assertStartsLeft(ctx.db, driverId, ctx.now());
    opened = await ask(ctx, provider.createSession());
    if (opened === null) throw noAnswer();
  }
  const { body } = await runIdempotent<SessionStarted>(ctx.db, request, async (trx) => {
    if (opened === null) throw noAnswer();
    await lockDriver(trx, driverId);
    const standing = await standingOf(trx, driverId);
    assertMayStart(standing);
    const now = ctx.now();
    await assertStartsLeft(trx, driverId, now);
    const sessionId = newId("idv", now.getTime());
    await tables(trx).insertInto("identity_sessions").values({ session_id: sessionId, driver_id: driverId, provider: provider.name, provider_session_id: opened.providerSessionId, created_at: now }).execute();
    return { status: 201, body: { sessionId, provider: provider.name, providerSessionId: opened.providerSessionId, triesLeft: triesLeft(standing.failures) } };
  });
  return body;
}

async function loadSession(ex: Executor, driverId: string, sessionId: string) {
  const row = await tables(ex).selectFrom("identity_sessions").selectAll().where("session_id", "=", sessionId).where("driver_id", "=", driverId).executeTakeFirst();
  if (row === undefined) throw notFound("No such identity check.", REASON.notFound);
  return row;
}

/** POST /driver/identity/sessions/{id}/finish. A check already finished gives its answer again and changes nothing. */
export async function finishSession(ctx: IdentityContext, request: IdempotencyRequest, sessionId: string): Promise<SessionFinished> {
  const driverId = request.subjectId;
  const { provider } = await driverWithCheckOn(ctx.db, ctx.provider, driverId);
  const open = await loadSession(ctx.db, driverId, sessionId);
  let outcome: IdentityOutcome | null = null;
  if (open.result === null) {
    assertStillOpen(await standingOf(ctx.db, driverId), open.created_at);
    outcome = await ask(ctx, provider.readResult(open.provider_session_id));
  }
  const { body } = await runIdempotent<SessionFinished>(ctx.db, request, async (trx) => {
    await lockDriver(trx, driverId);
    // Turned off while the provider was asked: nothing is decided any more.
    await driverWithCheckOn(trx, ctx.provider, driverId);
    const session = await loadSession(trx, driverId, sessionId);
    const standing = await standingOf(trx, driverId);
    if (session.result !== null) {
      return { status: 200, body: { sessionId, result: session.result, triesLeft: triesLeft(standing.failures), ...(session.photo_to_review ? { profilePhoto: "in_review" as const } : {}) } };
    }
    assertStillOpen(standing, session.created_at);
    if (outcome === null || outcome.outcome === "no_answer") throw noAnswer();
    const now = ctx.now();
    if (outcome.outcome === "failed") {
      const failures = standing.failures + 1;
      const result = failures >= MAX_FAILURES ? ("sent_to_support" as const) : ("retry" as const);
      await tables(trx).updateTable("identity_sessions").set({ result, finished_at: now }).where("session_id", "=", sessionId).execute();
      return { status: 200, body: { sessionId, result, triesLeft: triesLeft(failures) } };
    }
    await checkDocument(trx, SYSTEM, driverId, INFO_SESSION, { decision: "approved" }, now);
    const photoToReview = outcome.profilePhoto === "mismatch" && (await photoBackToReview(trx, driverId, now));
    await tables(trx).updateTable("identity_sessions").set({ result: "passed", photo_to_review: photoToReview, finished_at: now }).where("session_id", "=", sessionId).execute();
    return { status: 200, body: { sessionId, result: "passed", triesLeft: MAX_FAILURES, ...(photoToReview ? { profilePhoto: "in_review" as const } : {}) } };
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

/* ---------------------------------------------------------------- support's list */

/**
 * GET /admin/identity/reviews: the drivers waiting for support, oldest first, of the countries where the check is on.
 * Support answers with today's mark (POST /admin/drivers/{id}/documents/info_session/check), which takes him off it.
 */
export async function listReviews(ctx: IdentityContext, who: Principal, input: { cursor?: string | undefined; limit: number }): Promise<{ items: IdentityReview[]; nextCursor: string | null }> {
  const on = ctx.provider === null ? [] : (await tables(ctx.db).selectFrom("identity_check_settings").select("country").where("enabled", "=", true).execute()).map((r) => r.country);
  if (on.length === 0) throw new ApiError("forbidden", "The identity check is not on in any country.", { reason: REASON.off });
  let q = tables(ctx.db).selectFrom("identity_sessions as s").innerJoin("drivers as d", "d.driver_id", "s.driver_id")
    .leftJoin("documents as i", (j) => j.onRef("i.owner_id", "=", "s.driver_id").on("i.owner_kind", "=", "driver").on("i.type", "=", INFO_SESSION))
    .select(["s.session_id", "s.driver_id", "s.finished_at", "d.country"])
    .where("s.result", "=", "sent_to_support").where("d.country", "in", on)
    .where((eb) => eb.or([eb("i.reviewed_at", "is", null), eb("s.finished_at", ">", eb.ref("i.reviewed_at"))]));
  if (!adminCoversZone(who, "*")) q = q.where(sql<boolean>`d.zone_ids && ${who.zones}::text[]`);
  if (input.cursor !== undefined) q = q.where("s.session_id", ">", input.cursor);
  const rows = await q.orderBy("s.session_id").limit(input.limit + 1).execute();
  const page = rows.slice(0, input.limit);
  return {
    items: page.map((r) => ({ sessionId: r.session_id, driverId: r.driver_id, country: r.country, sentAt: r.finished_at!.toISOString() })),
    nextCursor: rows.length > input.limit ? page[page.length - 1]!.session_id : null,
  };
}
