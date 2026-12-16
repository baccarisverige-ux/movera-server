import type { FastifyInstance, FastifyRequest } from "fastify";
import { sql, type ColumnType } from "kysely";
import { z } from "zod";
import { audit } from "../admin/audit.js";
import { riderInZones, zonesOf } from "../admin/lists.js";
import { authenticateAdmin, type Principal } from "../auth/guard.js";
import { contract } from "../contract/contract.js";
import type { Db, Executor, Trx } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { runIdempotent } from "../http/idempotency.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import type { StripeCardApi } from "./stripe.js";

/**
 * Fable security H2 / fix plan step 4, owner Q1 2026-12-16 (contract.json#cardPayments.cardTestingLimits and
 * walletBinding, v0.18.226). Card testing is stopped per RIDER, in the database (one count for every server copy):
 *   - every refused card attempt is one row of card_attempt_failures (source only; never a card number or Stripe text);
 *   - perHour refusals in the last hour or perDay in the last 24 hours (counted after the last admin Unblock) start a
 *     block of blockHours (card_attempt_blocks); card methods then answer 429 card_attempts_blocked BEFORE any Stripe call;
 *   - pay in car and the wallet are never touched; a success does not clear the count.
 * The numbers are one admin setting row (card_limit_settings; missing = the contract defaults).
 * Rule M10: nothing here keeps a transaction open while Stripe answers; the block read and the failure write are short
 * statements of their own.
 */
type At = ColumnType<Date, Date, Date>;
type MaybeAt = ColumnType<Date | null, Date | null | undefined, Date | null>;
type MaybeText = ColumnType<string | null, string | null | undefined, string | null>;
export type CardAttemptSource = "setup_failed" | "card_save" | "hold" | "switch" | "route_change" | "reconfirm" | "adopt" | "wallet_check";
interface CardAttemptFailuresTable { failure_id: ColumnType<string, never, never>; rider_id: string; at: At; source: CardAttemptSource; event_id: MaybeText }
interface CardAttemptBlocksTable { block_id: ColumnType<string, never, never>; rider_id: string; blocked_at: At; until: At; cleared_at: MaybeAt; cleared_by: MaybeText; clear_reason: MaybeText }
interface CardLimitSettingsTable { id: number; per_hour: number; per_day: number; block_hours: number; updated_at: At; updated_by: MaybeText }
declare module "../db/schema.js" {
  interface Database {
    card_attempt_failures: CardAttemptFailuresTable;
    card_attempt_blocks: CardAttemptBlocksTable;
    card_limit_settings: CardLimitSettingsTable;
  }
}

type Limits = { perHour: number; perDay: number; blockHours: number };
const CTL = (contract as unknown as { cardPayments: { cardTestingLimits: { defaults: Limits; bounds: Record<keyof Limits, [number, number]> } } }).cardPayments.cardTestingLimits;
export const CARD_TESTING_DEFAULTS: Limits = CTL.defaults;
const HOUR = 3_600_000;
const KEEP_MS = 90 * 24 * HOUR;

export async function readCardLimits(ex: Executor): Promise<Limits & { updatedAt: Date | null; updatedBy: string | null }> {
  const row = await ex.selectFrom("card_limit_settings").selectAll().where("id", "=", 1).executeTakeFirst();
  if (!row) return { ...CARD_TESTING_DEFAULTS, updatedAt: null, updatedBy: null };
  return { perHour: row.per_hour, perDay: row.per_day, blockHours: row.block_hours, updatedAt: row.updated_at, updatedBy: row.updated_by };
}

async function runningBlock(ex: Executor, riderId: string, now: Date) {
  return ex.selectFrom("card_attempt_blocks").selectAll().where("rider_id", "=", riderId).where("cleared_at", "is", null).where("until", ">", now).orderBy("until", "desc").limit(1).executeTakeFirst();
}

/** Refusals are counted after the last admin Unblock only (contract cardTestingLimits.success). */
async function countSince(ex: Executor, riderId: string, now: Date) {
  const cleared = await ex.selectFrom("card_attempt_blocks").select((eb) => eb.fn.max("cleared_at").as("at")).where("rider_id", "=", riderId).executeTakeFirst();
  const floor = (cleared?.at as Date | null | undefined) ?? new Date(0);
  const day = new Date(Math.max(now.getTime() - 24 * HOUR, floor.getTime()));
  const hour = new Date(Math.max(now.getTime() - HOUR, floor.getTime()));
  const row = await ex
    .selectFrom("card_attempt_failures")
    .select([sql<string>`count(*) FILTER (WHERE at > ${hour})`.as("h"), sql<string>`count(*) FILTER (WHERE at > ${day})`.as("d")])
    .where("rider_id", "=", riderId)
    .where("at", ">", day)
    .where("at", "<=", now)
    .executeTakeFirstOrThrow();
  return { lastHour: Number(row.h), lastDay: Number(row.d), since: day };
}

export const cardsBlocked = (until: Date, now: Date) =>
  new ApiError("rate_limited", "Too many card attempts. Choose another way to pay, or try a card again later.", { reason: "card_attempts_blocked", retryAfterSeconds: Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 1000)) });

/** 429 card_attempts_blocked while the rider is blocked (contract cardTestingLimits.blocked). Call BEFORE any Stripe call. */
export async function assertCardsAllowed(ex: Executor, riderId: string, now: Date): Promise<void> {
  const block = await runningBlock(ex, riderId, now);
  if (block) throw cardsBlocked(block.until, now);
}

/**
 * One refused card attempt of the rider. A Stripe event counts once (event id unique per rider). Starts a block when
 * the rider reaches perHour in the last hour or perDay in the last 24 hours and none is running. Never throws.
 */
export async function recordCardFailure(ex: Executor, riderId: string, source: CardAttemptSource, now: Date, eventId: string | null = null): Promise<void> {
  try {
    const added = await ex
      .insertInto("card_attempt_failures")
      .values({ rider_id: riderId, at: now, source, event_id: eventId })
      .onConflict((oc) => oc.columns(["rider_id", "event_id"]).where("event_id", "is not", null).doNothing())
      .returning("rider_id")
      .executeTakeFirst();
    if (!added) return;
    await ex.deleteFrom("card_attempt_failures").where("rider_id", "=", riderId).where("at", "<", new Date(now.getTime() - KEEP_MS)).execute();
    const limits = await readCardLimits(ex);
    const { lastHour, lastDay } = await countSince(ex, riderId, now);
    if (lastHour < limits.perHour && lastDay < limits.perDay) return;
    if (await runningBlock(ex, riderId, now)) return;
    await ex.insertInto("card_attempt_blocks").values({ rider_id: riderId, blocked_at: now, until: new Date(now.getTime() + limits.blockHours * HOUR) }).execute();
  } catch {
    // Counting must never turn a card answer into a 500; the refusal itself is still answered.
  }
}

/** Errors that come from the server's own card checks and must be answered at once (never left to the booking transaction). */
const ownRefusals = new WeakSet<Error>();
export const isCardRefusal = (e: unknown): boolean => e instanceof Error && ownRefusals.has(e);
const walletRefused = () => {
  const e = badRequest("This payment method cannot be used. Choose another one.", "payment_method_not_available");
  ownRefusals.add(e);
  return e;
};

/**
 * contract walletBinding: an apple_pay / google_pay pm_ must be that wallet type and not another customer's. Reads the
 * payment method from Stripe (no transaction open). A refusal is counted (wallet_check) and answered 400.
 */
export async function checkWalletPaymentMethod(ex: Executor, card: StripeCardApi, input: { riderId: string; method: string; paymentMethodId: string; customerId: string }, now: Date): Promise<void> {
  const pm = await card.paymentMethod(input.paymentMethodId);
  if (pm.walletType === input.method && (pm.customerId === null || pm.customerId === input.customerId)) return;
  await recordCardFailure(ex, input.riderId, "wallet_check", now);
  throw walletRefused();
}

/** contract walletBinding: the payment method of an adopted hold (pi_) fits the ride's method. */
export async function adoptedMethodFits(ex: Executor, card: StripeCardApi, input: { riderId: string; method: string; paymentMethodId: string }): Promise<boolean> {
  if (input.method === "card") {
    const saved = await ex.selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", input.paymentMethodId).where("rider_id", "=", input.riderId).where("removed_at", "is", null).executeTakeFirst();
    return saved !== undefined;
  }
  const pm = await card.paymentMethod(input.paymentMethodId);
  return pm.walletType === input.method;
}

/** Stripe setup_intent.setup_failed (platform webhook): one refusal for the rider its metadata names, once per event. */
export async function setupFailedEvent(trx: Trx, object: Record<string, unknown>, eventId: string, now: Date): Promise<void> {
  const riderId = ((object["metadata"] ?? {}) as Record<string, unknown>)["riderId"];
  if (typeof riderId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(riderId)) return;
  await recordCardFailure(trx, riderId, "setup_failed", now, eventId);
}

/* ---- admin (contract cardTestingLimits.adminSetting / adminRider) ---- */
const B = CTL.bounds;
const Reason = z.string().trim().min(3).max(300);
const LimitsBody = z.object({
  perHour: z.number().int().min(B.perHour[0]).max(B.perHour[1]),
  perDay: z.number().int().min(B.perDay[0]).max(B.perDay[1]),
  blockHours: z.number().int().min(B.blockHours[0]).max(B.blockHours[1]),
  reason: z.string().optional(),
});
const ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const needReason = (raw: unknown): string => {
  const r = Reason.safeParse(raw);
  if (!r.success) throw badRequest("Write a reason (3 to 300 characters).", "reason_required");
  return r.data;
};

async function riderCardBlock(ex: Executor, riderId: string, now: Date) {
  const block = await runningBlock(ex, riderId, now);
  const { lastHour, lastDay, since } = await countSince(ex, riderId, now);
  const last = await ex.selectFrom("card_attempt_failures").select("source").where("rider_id", "=", riderId).where("at", ">", since).orderBy("at", "desc").orderBy("failure_id", "desc").limit(10).execute();
  return {
    blocked: block !== undefined,
    ...(block ? { until: block.until.toISOString(), blockedAt: block.blocked_at.toISOString() } : {}),
    failuresLastHour: lastHour,
    failuresLastDay: lastDay,
    lastSources: last.map((r) => r.source),
  };
}
const limitsView = (l: Awaited<ReturnType<typeof readCardLimits>>, now: Date) => ({ perHour: l.perHour, perDay: l.perDay, blockHours: l.blockHours, updatedAt: (l.updatedAt ?? now).toISOString(), ...(l.updatedBy ? { updatedBy: l.updatedBy } : {}) });

export async function cardLimitRoutes(app: FastifyInstance, deps: { db: Db; jwtSecret: string; clock?: () => Date }): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const keyOf = (request: FastifyRequest) => {
    const value = request.headers["idempotency-key"];
    return Array.isArray(value) ? value[0] : value;
  };
  const idem = (request: FastifyRequest, subjectId: string) => ({ actor: "admin" as const, subjectId, key: keyOf(request), method: request.method, route: request.url.split("?")[0]!, body: request.body ?? null });
  const riderExists = async (who: Principal, riderId: string) => {
    const row = await deps.db.selectFrom("riders").select("rider_id").where("rider_id", "=", riderId).executeTakeFirst();
    if (!row) throw new ApiError("not_found", "No such rider.", { reason: "rider_not_found" });
    // Route matrix: a rider who never rode in the admin's zones is 403 (as Add money to wallet).
    const zones = zonesOf(who);
    if (zones) {
      const seen = await deps.db.selectFrom("riders").select("rider_id").where("rider_id", "=", riderId).where(riderInZones(zones)).executeTakeFirst();
      if (!seen) throw new ApiError("forbidden", "This rider has not ridden in your zones.", { reason: "zone_out_of_scope" });
    }
  };

  app.get(`${API_PREFIX}/admin/payments/card-limits`, async (request) => {
    await authenticateAdmin(request, guard, "finance.read");
    return limitsView(await readCardLimits(deps.db), now());
  });
  app.put(`${API_PREFIX}/admin/payments/card-limits`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.publish");
    const body = parseBody(LimitsBody, request.body ?? {});
    const reason = needReason(body.reason);
    return (
      await runIdempotent(deps.db, idem(request, who.subjectId), async (trx) => {
        const before = await readCardLimits(trx);
        const at = now();
        const values = { per_hour: body.perHour, per_day: body.perDay, block_hours: body.blockHours, updated_at: at, updated_by: who.subjectId };
        await trx.insertInto("card_limit_settings").values({ id: 1, ...values }).onConflict((oc) => oc.column("id").doUpdateSet(values)).execute();
        const after = { perHour: body.perHour, perDay: body.perDay, blockHours: body.blockHours };
        await audit(trx, { adminId: who.subjectId, action: "card_limits.update", targetType: "card_limit_settings", targetId: "1", detail: { before: { perHour: before.perHour, perDay: before.perDay, blockHours: before.blockHours }, after, reason }, at });
        return { status: 200, body: limitsView(await readCardLimits(trx), at) };
      })
    ).body;
  });
  app.get(`${API_PREFIX}/admin/riders/:riderId/card-block`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.read");
    const { riderId } = parseBody(z.object({ riderId: ID }), request.params);
    await riderExists(who, riderId);
    return riderCardBlock(deps.db, riderId, now());
  });
  app.post(`${API_PREFIX}/admin/riders/:riderId/card-block/clear`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.edit");
    const { riderId } = parseBody(z.object({ riderId: ID }), request.params);
    const reason = needReason((request.body as { reason?: unknown } | null)?.["reason"]);
    await riderExists(who, riderId);
    return (
      await runIdempotent(deps.db, idem(request, who.subjectId), async (trx) => {
        const at = now();
        const block = await runningBlock(trx, riderId, at);
        if (!block) throw new ApiError("conflict", "This rider is not blocked from card payments.", { reason: "card_block_not_found" });
        await trx.updateTable("card_attempt_blocks").set({ cleared_at: at, cleared_by: who.subjectId, clear_reason: reason }).where("rider_id", "=", riderId).where("cleared_at", "is", null).where("until", ">", at).execute();
        await audit(trx, { adminId: who.subjectId, action: "rider.card_unblock", targetType: "rider", targetId: riderId, detail: { reason, until: block.until.toISOString() }, at });
        return { status: 200, body: await riderCardBlock(trx, riderId, at) };
      })
    ).body;
  });
}
