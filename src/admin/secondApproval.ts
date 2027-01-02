import type { FastifyInstance, FastifyRequest } from "fastify";
import { sql, type ColumnType } from "kysely";
import { z } from "zod";
import { authenticateAdmin, type Principal } from "../auth/guard.js";
import { fileApproval, registerApprovalHandler } from "./approvals.js";
import type { Db, Executor, Trx } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { runIdempotent } from "../http/idempotency.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { claimOp, noteFailure, noteSuccess, recordOp } from "../payments/cardOps.js";
import type { StripeApi } from "../payments/stripe.js";
import { FEE_PAYMENT_CHANGED, feeRefundChoice, refundFeePayment, type FeeRefundChoice } from "../riders/feeStripe.js";
import { newId } from "../ids.js";
import { adminCoversZone } from "../auth/guard.js";
import { audit } from "./audit.js";
import { ADMIN_ROLES, permissionsOf, type AdminRole } from "./permissions.js";
import { requireFreshSecondFactor, withSecondFactorFailures, type SecondFactorProof } from "./secondFactor.js";
import { enrolledAt } from "./totp.js";
import "../payments/cardSchema.js";
import { alertOnce } from "../payments/cardEvents.js";

/**
 * v0.18.226 (contract.json#adminApproval; fix plan 13b, owner Q5 + P1 4a "START ON"): admin refunds above a maximum per
 * currency need a SECOND admin (the existing approvals queue), or, when no other admin could approve, the requester's
 * own fresh two-step code in the same call. The switch and the maximums are a super admin setting; no row = ON with the
 * contract defaults. Fable A1: the amount compared is the TOTAL on that trip (already refunded + pending + this one), so
 * splitting never beats the limit. Fable A2: a currency with no maximum is held at every amount (fail closed).
 */
interface AdminApprovalSettingsTable { id: number; on_switch: boolean; max_minor: ColumnType<unknown, string, string>; updated_at: ColumnType<Date, Date, Date>; updated_by: ColumnType<string | null, string | null | undefined, string | null> }
declare module "../db/schema.js" {
  interface Database {
    admin_approval_settings: AdminApprovalSettingsTable;
  }
}

// Part B (owner Q-A 2026-12-17): 600 TND. TND has 3 decimals (contract.json#currencies.TND.exponent, rules/money.ts currencyInfo): 600 000 millimes.
export const APPROVAL_DEFAULTS = { on: true, maxMinor: { SEK: 200_000, EUR: 18_000, TND: 600_000 } as Record<string, number> };
export type ApprovalSettings = { on: boolean; maxMinor: Record<string, number>; updatedAt?: Date; updatedBy?: string };

export async function approvalSettings(ex: Executor): Promise<ApprovalSettings> {
  const row = await ex.selectFrom("admin_approval_settings").selectAll().where("id", "=", 1).executeTakeFirst();
  if (!row) return { on: APPROVAL_DEFAULTS.on, maxMinor: { ...APPROVAL_DEFAULTS.maxMinor } };
  const raw = (typeof row.max_minor === "string" ? JSON.parse(row.max_minor) : row.max_minor) as Record<string, unknown>;
  const maxMinor = Object.fromEntries(Object.entries(raw ?? {}).filter(([, v]) => typeof v === "number" && v > 0)) as Record<string, number>;
  return { on: row.on_switch, maxMinor, updatedAt: row.updated_at, ...(row.updated_by ? { updatedBy: row.updated_by } : {}) };
}

/** Fable A3: the staging robot (ADMIN_TEST_EMAIL) never counts as "another admin" (app.ts sets it from the env). */
let robotEmail: string | null = null;
export function setApprovalRobotEmail(email: string | undefined): void {
  robotEmail = email ? email.trim().toLowerCase() : null;
}

/** Other active admins who could approve: the permission (or super), every zone or the request's zone; never the requester or the robot. */
export async function otherApprovers(ex: Executor, requesterId: string, permission: string, zoneId: string | null): Promise<number> {
  const roles = (ADMIN_ROLES as readonly AdminRole[]).filter((r) => permissionsOf(r).includes(permission));
  if (roles.length === 0) return 0;
  let q = ex.selectFrom("admins").select((eb) => eb.fn.countAll<string>().as("n")).where("active", "=", true).where("admin_id", "!=", requesterId).where("role", "in", roles).where("password_hash", "is not", null);
  if (robotEmail) q = q.where("email", "!=", robotEmail);
  // Part B (Fable ruling 4): an action without a zone (a payout run over several zones) only counts all-zones admins.
  q = zoneId ? q.where((eb) => eb.or([eb("zone_ids", "is", null), sql<boolean>`${zoneId} = ANY(zone_ids)`])) : q.where("zone_ids", "is", null);
  return Number((await q.executeTakeFirstOrThrow()).n);
}

/** aware: the panel sends approvalAware (it shows a 202 as "waiting"); without it an amount over the limit is refused, nothing filed. */
export type MoneyGate = { totalMinor: number; amountMinor: number; currency: string; aware?: boolean | undefined; secondFactor?: SecondFactorProof | undefined };
/**
 * In the request's transaction: "run" (switch OFF, or the total within the maximum), "self_approved" (no other admin
 * could approve and the requester's fresh code was right) or "file" (a second admin decides). A single admin without a
 * code: 403 second_factor_required; not enrolled: 403 totp_not_enrolled (no back door).
 */
export async function moneyGate(trx: Trx, who: Principal, permission: string, zoneId: string | null, gate: MoneyGate, now: Date): Promise<"run" | "self_approved" | "file"> {
  const s = await approvalSettings(trx);
  if (!s.on) return "run";
  const max = s.maxMinor[gate.currency];
  if (max !== undefined && Math.abs(gate.totalMinor) <= max) return "run";
  // Fable ruling 9: an older panel would show a held request as done; it is told to reload instead (nothing moves).
  if (gate.aware !== true) throw new ApiError("conflict", ADMIN_UPDATE_REQUIRED, { reason: "admin_update_required" });
  if ((await otherApprovers(trx, who.subjectId, permission, zoneId)) > 0) return "file";
  if (!(await enrolledAt(trx, who.subjectId))) throw new ApiError("forbidden", "Set up two-step sign-in to approve amounts over the limit.", { reason: "totp_not_enrolled" });
  if (!gate.secondFactor || (gate.secondFactor.totpCode === undefined && gate.secondFactor.recoveryCode === undefined)) {
    throw new ApiError("forbidden", "This amount is over the limit. Enter your two-step sign-in code to approve it yourself.", { reason: "second_factor_required" });
  }
  await requireFreshSecondFactor(trx, who.subjectId, gate.secondFactor, now);
  return "self_approved";
}

export const ADMIN_UPDATE_REQUIRED = "This amount needs a second admin. Reload the admin panel to send it for approval.";
export const SecondFactorBody = z.object({ totpCode: z.string().regex(/^[0-9]{6}$/).optional(), recoveryCode: z.string().min(10).max(20).optional() }).optional();

/* ---- the fee refund of an approval: through the outbox, sent by the card job after the approval's commit (Fable A4) ---- */

export const FEE_REFUND_ACTION = "rider.fee_stripe_refund";
export const FEE_REFUND_OP = "approved_fee_refund";
export type FeeRefundPayload = { riderId: string; tripId: string; reason: string; requestedBy: string; approvalId?: string; /** v0.18.362: the payment asked for and what goes back of it (missing on a request filed before). */ paymentIntentId?: string; amountMinor?: number };

/** A waiting fee refund that can no longer run as it was asked; after the reason only a marker, never a sentence. */
export const REFUND_CHANGED = "refund_changed";
/** The payment and the amount a waiting request was asked for, or what changed since. Filed before 0.18.362 neither is
 * in it: with one payment ever paid that one is meant, with more nobody can say which, so none is taken; the amount asked
 * for stands in the request's own row (what the second admin saw). */
async function askedFeeRefund(trx: Trx, p: FeeRefundPayload): Promise<{ choice: FeeRefundChoice; changed: "payment" | "amount" | null }> {
  const choice = await feeRefundChoice(trx, p.riderId, p.tripId, p.paymentIntentId);
  if ("refuse" in choice || (p.paymentIntentId === undefined && choice.everPaid > 1)) return { choice, changed: "payment" };
  const asked = p.amountMinor ?? (await askedAmountOf(trx, p));
  return { choice, changed: asked === choice.pay.amountMinor ? null : "amount" };
}
async function askedAmountOf(trx: Trx, p: FeeRefundPayload): Promise<number | null> {
  const row = await trx.selectFrom("approvals").select("amount_minor").where("action", "=", FEE_REFUND_ACTION).where("target_id", "=", p.tripId).where(sql<string>`payload->>'approvalId'`, "=", p.approvalId ?? "").executeTakeFirst();
  return row?.amount_minor == null ? null : Number(row.amount_minor);
}

/**
 * The approval's handler: only writes the outbox op (key = approval id); never calls Stripe in this transaction. The payment
 * asked for is looked at again first: given back since, or another amount now = the request is rejected (refund_changed).
 */
export async function queueApprovedFeeRefund(trx: Trx, payload: FeeRefundPayload, approvalKey: string, now: Date): Promise<{ queued: string } | { rejectApproval: { reason: string; message: string } }> {
  const { choice, changed } = await askedFeeRefund(trx, payload);
  if (changed || "refuse" in choice) return { rejectApproval: { reason: REFUND_CHANGED, message: changed ?? "payment" } };
  await claimOp(trx, { key: `approval:${approvalKey}`, kind: FEE_REFUND_OP, ref: payload.riderId, payload: { ...payload, paymentIntentId: choice.pay.paymentIntentId, amountMinor: choice.pay.amountMinor } }, now);
  return { queued: approvalKey };
}

/** Card job part: each approved fee refund once (Stripe's idempotency key refund:<pi>:<amount> covers a crash mid-way). */
let feeStripe: StripeApi | null = null;
/** app.ts: the Stripe client the fee refunds use (the same one the route uses). */
export function setApprovalStripe(stripe: StripeApi | null | undefined): void {
  feeStripe = stripe ?? null;
}
export async function sendApprovedFeeRefunds(db: Db, now: Date): Promise<number> {
  const stripe = feeStripe;
  if (!stripe) return 0;
  const ops = await db.selectFrom("card_ops").select(["op_key", "payload"]).where("kind", "=", FEE_REFUND_OP).where("status", "=", "pending").orderBy("created_at").limit(50).execute();
  let sent = 0;
  for (const op of ops) {
    const p = op.payload as FeeRefundPayload;
    const who: Principal = { actor: "admin", subjectId: p.requestedBy, sessionId: "approval", zones: ["*"], role: "super" };
    try {
      await db.transaction().execute(async (trx) => {
        const still = await trx.selectFrom("card_ops").select("status").where("op_key", "=", op.op_key).forUpdate().executeTakeFirst();
        if (still?.status !== "pending") return;
        const { choice, changed } = await askedFeeRefund(trx, p);
        if (changed && "pay" in choice) throw new ApiError("conflict", changed, { reason: REFUND_CHANGED });
        await refundFeePayment(trx, stripe, who, p.riderId, p.tripId, { reason: p.reason }, choice, now);
        await recordOp(trx, op.op_key, { id: op.op_key, ok: true }, now);
      });
      await noteSuccess(db, op.op_key, now);
      sent++;
    } catch (error) {
      if (error instanceof ApiError && (error.options.reason === "no_stripe_payment" || error.status === 409)) {
        // Nothing left to refund (already refunded since): closed, never retried for ever. Fable S1: a second admin
        // approved money back and none moved, so one audit line and one card alert say so (same transaction).
        const why = error.options.reason === FEE_PAYMENT_CHANGED ? "no_stripe_payment" : (error.options.reason ?? "conflict"); // the word this line always had for a payment given back since
        await db.transaction().execute(async (trx) => {
          await recordOp(trx, op.op_key, { id: op.op_key, ok: false, result: { reason: why } }, now);
          const trip = await trx.selectFrom("trips").select("zone_id").where("trip_id", "=", p.tripId).executeTakeFirst();
          await audit(trx, { adminId: null, action: `${FEE_REFUND_ACTION}.approved_not_sent`, targetType: "rider", targetId: p.riderId, zoneId: trip?.zone_id ?? null, detail: { tripId: p.tripId, approvalId: p.approvalId ?? null, requestedBy: p.requestedBy, reason: why }, at: now });
          await alertOnce(trx, `approved_fee_refund_not_sent:${op.op_key}`, { zoneId: trip?.zone_id ?? null, tripId: p.tripId, title: "An approved fee refund was not sent", detail: `Nothing left to refund on the fee's card payment (${why}). Rider ${p.riderId}, approval ${p.approvalId ?? "-"}.` }, now);
        });
        continue;
      }
      await noteFailure(db, op.op_key, error, now);
    }
  }
  return sent;
}

/* ---- the setting (super admin; fresh second factor; reason; audited) ---- */

const Currency = z.string().regex(/^[A-Z]{3}$/);
const SettingBody = z.object({
  on: z.boolean(),
  maxMinor: z.record(Currency, z.number().int().positive()),
  reason: z.string().optional(),
  totpCode: z.string().regex(/^[0-9]{6}$/).optional(),
  recoveryCode: z.string().min(10).max(20).optional(),
});
const view = (s: ApprovalSettings) => ({ on: s.on, maxMinor: s.maxMinor, defaults: { on: APPROVAL_DEFAULTS.on, maxMinor: APPROVAL_DEFAULTS.maxMinor }, ...(s.updatedAt ? { updatedAt: s.updatedAt.toISOString() } : {}), ...(s.updatedBy ? { updatedBy: s.updatedBy } : {}) });

export async function secondApprovalRoutes(app: FastifyInstance, deps: { db: Db; jwtSecret: string; clock?: () => Date }): Promise<void> {
  // Registered here (not at import): approvals.ts and this file import each other.
  registerApprovalHandler(FEE_REFUND_ACTION, async (trx, payload, _approvedBy, _requestedBy, now) => queueApprovedFeeRefund(trx, payload as FeeRefundPayload, String((payload as FeeRefundPayload).approvalId), now));
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const keyOf = (request: FastifyRequest) => {
    const value = request.headers["idempotency-key"];
    return Array.isArray(value) ? value[0] : value;
  };
  app.get(`${API_PREFIX}/admin/payments/second-approval`, async (request) => {
    await authenticateAdmin(request, guard, "finance.read");
    return view(await approvalSettings(deps.db));
  });
  app.put(`${API_PREFIX}/admin/payments/second-approval`, async (request) => {
    const who = await authenticateAdmin(request, guard);
    if (who.role !== "super") throw new ApiError("forbidden", "Only a super admin can change this.", { reason: "missing_permission" });
    const body = parseBody(SettingBody, request.body ?? {});
    const reason = z.string().trim().min(3).max(300).safeParse(body.reason);
    if (!reason.success) throw badRequest("Write a reason (3 to 300 characters).", "reason_required");
    await withSecondFactorFailures(deps.db, who.subjectId, request.ip, now(), () =>
      runIdempotent(deps.db, { actor: "admin", subjectId: who.subjectId, key: keyOf(request), method: request.method, route: request.url.split("?")[0]!, body: request.body ?? null }, async (trx) => {
        const at = now();
        // Fable A5: every change needs the caller's fresh second factor; not enrolled = no change (no back door).
        if (!(await enrolledAt(trx, who.subjectId))) throw new ApiError("forbidden", "Set up two-step sign-in to change this setting.", { reason: "totp_not_enrolled" });
        await requireFreshSecondFactor(trx, who.subjectId, { totpCode: body.totpCode, recoveryCode: body.recoveryCode }, at);
        const before = await approvalSettings(trx);
        const values = { on_switch: body.on, max_minor: JSON.stringify(body.maxMinor), updated_at: at, updated_by: who.subjectId };
        await trx.insertInto("admin_approval_settings").values({ id: 1, ...values }).onConflict((oc) => oc.column("id").doUpdateSet(values)).execute();
        await audit(trx, { adminId: who.subjectId, action: "approval.settings_update", targetType: "admin_approval_settings", targetId: "1", detail: { before: { on: before.on, maxMinor: before.maxMinor }, after: { on: body.on, maxMinor: body.maxMinor }, reason: reason.data }, at });
        return { status: 200, body: null };
      }),
    );
    return view(await approvalSettings(deps.db));
  });
}

/**
 * POST /admin/riders/{riderId}/fees/{tripId}/stripe-refund (Fable Part A route 5): the refund of a fee's card payment
 * over the maximum is filed for a second admin (answer 202) or self-approved with a fresh code; null = go on as before.
 */
export async function feeRefundGate(trx: Trx, who: Principal, riderId: string, tripId: string, body: { reason: string; secondFactor?: SecondFactorProof | undefined; approvalAware?: boolean | undefined }, choice: FeeRefundChoice, now: Date): Promise<{ status: number; body: unknown } | null> {
  const trip = await trx.selectFrom("trips").select(["zone_id"]).where("trip_id", "=", tripId).where("rider_id", "=", riderId).executeTakeFirst();
  if (!trip || !adminCoversZone(who, trip.zone_id)) return null; // the refund itself answers (404 / 403) as before
  if ("refuse" in choice) return null;
  const { paymentIntentId, amountMinor: back, currency } = choice.pay;
  const waiting = await trx.selectFrom("approvals").select((eb) => eb.fn.coalesce(eb.fn.sum<string>("amount_minor"), eb.val("0")).as("n")).where("action", "=", FEE_REFUND_ACTION).where("target_id", "=", tripId).where("status", "=", "pending_approval").where("expires_at", ">", now).executeTakeFirstOrThrow();
  const money: MoneyGate = { amountMinor: back, currency, totalMinor: back + Number(waiting.n), aware: body.approvalAware === true, secondFactor: body.secondFactor };
  const decision = await moneyGate(trx, who, "approval.decide", trip.zone_id, money, now);
  if (decision === "run") return null;
  if (decision === "self_approved") {
    await audit(trx, { adminId: who.subjectId, action: `${FEE_REFUND_ACTION}.self_approved_2fa`, targetType: "rider", targetId: riderId, zoneId: trip.zone_id, detail: { tripId, amountMinor: back, currency }, at: now });
    return null;
  }
  const payload: FeeRefundPayload = { riderId, tripId, reason: body.reason.trim(), requestedBy: who.subjectId, approvalId: newId("apr", now.getTime()), paymentIntentId, amountMinor: back };
  if (!payload.reason) throw new ApiError("invalid_request", "Write why the fee is refunded.", { reason: "reason_required" });
  const pending = await fileApproval(trx, who, { action: FEE_REFUND_ACTION, targetType: "rider", targetId: tripId, zoneId: trip.zone_id, payload, approvePermission: "approval.decide", money }, now);
  return { status: 202, body: pending };
}
