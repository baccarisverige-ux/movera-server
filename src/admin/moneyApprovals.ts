import { sql } from "kysely";
import type { Principal } from "../auth/guard.js";
import type { Trx } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { creditRiderWallet } from "../riders/walletCredit.js";
import { riderPlace } from "../riders/place.js";
import { adminDriverPay } from "../trips/finish.js";
import { fileApproval, registerApprovalHandler, runOrRequest, type PendingApproval } from "./approvals.js";
import { audit } from "./audit.js";
import { createPayoutAdjustment, type PayoutAdjustmentBody } from "./payoutDetails.js";
import { driverInScope } from "./driversOwing.js";
import { approvePayoutRun, createPayout, makePayouts, type PayoutRow } from "./payouts.js";
import type { SecondFactorProof } from "./secondFactor.js";
import { adminDriverBonus, adminLostDriverBonus, adminReverseNoShow, type BonusGate } from "./trips.js";
import { insideCompany } from "../payments/companyStop.js";

/**
 * v0.18.226 P1 step 4 Part B (contract.json#adminApproval.partB; owner 2026-12-17 Q-A / Q-B1 / Q-B2): the second
 * approver above the maximum (2 000 kr / 180 EUR / 600 TND) on the money actions besides refunds: rider wallet credit,
 * a payout made by hand, the weekly payout run, payout adjustments, a trip's fare / driver pay change, a driver bonus on
 * a trip and a no-show reversal that gives the fee back. Each action is compared in its own currency with the done +
 * waiting + this total of its target (anti-splitting window per action); held only for a panel that sends approvalAware
 * (an older panel gets 409 admin_update_required, nothing filed). The approval payload is the request; the handler runs
 * the action in the approver's transaction, re-checking the target (version read again; a payout run or a hand-made
 * payout whose numbers changed is rejected with run_changed / payout_changed, never a different amount).
 */
export const WALLET_CREDIT_ACTION = "money.wallet_credit";
export const PAYOUT_CREATE_ACTION = "money.payout_create";
export const PAYOUT_RUN_ACTION = "money.payout_run";
export const PAYOUT_ADJUSTMENT_ACTION = "money.payout_adjustment";
export const DRIVER_PAY_ACTION = "money.driver_pay";
export const DRIVER_BONUS_ACTION = "money.driver_bonus";
export const REVERSE_NO_SHOW_ACTION = "money.reverse_no_show";
export const TRIP_ADJUST_FAMILY = ["trip.adjust", DRIVER_PAY_ACTION];

const DAY_MS = 24 * 60 * 60 * 1000;
type Gate = { aware?: boolean | undefined; secondFactor?: SecondFactorProof | undefined };
type Window = { kind: "trip" } | { kind: "day" } | { kind: "none" };

/** A handler's answer that rejects the approval (decideApproval marks it rejected with this reason as the note). */
export type ApprovalRejection = { rejectApproval: { reason: string; message: string } };
export const isApprovalRejection = (value: unknown): value is ApprovalRejection => typeof value === "object" && value !== null && "rejectApproval" in value;
const reject = (reason: string, message: string): ApprovalRejection => ({ rejectApproval: { reason, message } });

/** The requester as the approval's handler acts (their zones kept in the payload; never wider than when they asked). */
const requester = (payload: Record<string, unknown>, requestedBy: string): Principal => {
  const by = (payload["_requester"] ?? {}) as { zones?: string[]; role?: string; perms?: string[] };
  return { actor: "admin", subjectId: requestedBy, sessionId: "approval", zones: by.zones ?? [], ...(by.role ? { role: by.role } : {}), ...(by.perms ? { perms: by.perms } : {}) };
};
const asPayload = (who: Principal, body: Record<string, unknown>) => ({ ...body, _requester: { zones: who.zones, ...(who.role ? { role: who.role } : {}), ...(who.perms ? { perms: who.perms } : {}) } });

/**
 * Anti-splitting: what this target already moved in the window (the direct and self-approved runs from their audit
 * lines, the approved and still-waiting requests from approvals.amount_minor), in that currency.
 */
export async function doneAndWaiting(trx: Trx, actions: readonly string[], targetId: string, currency: string, since: Date | null, now: Date): Promise<number> {
  const names = actions.flatMap((a) => [a, `${a}.self_approved_2fa`]);
  let audited = trx
    .selectFrom("admin_audit")
    .select(sql<string>`coalesce(sum((detail->>'gateMinor')::bigint), 0)`.as("n"))
    .where("action", "in", names)
    .where("target_id", "=", targetId)
    .where(sql<boolean>`detail->>'gateCurrency' = ${currency}`);
  if (since) audited = audited.where("at", ">=", since);
  let filed = trx
    .selectFrom("approvals")
    .select(sql<string>`coalesce(sum(amount_minor), 0)`.as("n"))
    .where("action", "in", [...actions])
    .where("target_id", "=", targetId)
    .where("currency", "=", currency)
    .where((eb) => eb.or([eb("status", "=", "approved"), eb.and([eb("status", "=", "pending_approval"), eb("expires_at", ">", now)])]));
  if (since) filed = filed.where("requested_at", ">=", since);
  const [a, f] = await Promise.all([audited.executeTakeFirstOrThrow(), filed.executeTakeFirstOrThrow()]);
  return Number(a.n) + Number(f.n);
}

type Gated = { action: string; family?: readonly string[]; targetType: "trip" | "refund" | "rider" | "driver" | "payout"; targetId: string; zoneId: string | null; permission: string; amountMinor: number; currency: string; window: Window; payload: Record<string, unknown> };

/** One gated action: done + waiting + this against the maximum (moneyGate), with the gate fields in the payload (audit). */
async function gated<T>(trx: Trx, who: Principal, g: Gated, gate: Gate, now: Date): Promise<{ status: number; body: T | PendingApproval }> {
  const amountMinor = Math.abs(g.amountMinor);
  const since = g.window.kind === "day" ? new Date(now.getTime() - DAY_MS) : null;
  const before = g.window.kind === "none" ? 0 : await doneAndWaiting(trx, g.family ?? [g.action], g.targetId, g.currency, since, now);
  const ran = await runOrRequest<T>(trx, who, {
    action: g.action,
    targetType: g.targetType as never,
    targetId: g.targetId,
    zoneId: g.zoneId,
    payload: { ...asPayload(who, g.payload), gateMinor: amountMinor, gateCurrency: g.currency },
    approvePermission: g.permission,
    money: { amountMinor, currency: g.currency, totalMinor: before + amountMinor, aware: gate.aware === true, secondFactor: gate.secondFactor },
  }, now);
  return ran.ran ? { status: 200, body: ran.result } : { status: 202, body: ran.pending };
}

/**
 * The version an action checks: its own (the version guard stops a second click) when it runs at once or is
 * self-approved; the target's current one only when a SECOND admin approves later (the target may have moved since).
 */
const laterApproval = (approvedBy: string | null, requestedBy: string) => approvedBy !== null && approvedBy !== requestedBy;

/** Runs `fn` and undoes everything it wrote (a preview of what an action would do). */
async function dryRun<T>(trx: Trx, fn: () => Promise<T>): Promise<T> {
  await sql`SAVEPOINT p1_money_preview`.execute(trx);
  try {
    return await fn();
  } finally {
    await sql`ROLLBACK TO SAVEPOINT p1_money_preview`.execute(trx);
  }
}

const tripVersion = async (trx: Trx, tripId: string) => (await trx.selectFrom("trips").select(["version"]).where("trip_id", "=", tripId).executeTakeFirst())?.version;
const tripZone = async (trx: Trx, tripId: string) => {
  const t = await trx.selectFrom("trips").select(["zone_id", "currency"]).where("trip_id", "=", tripId).executeTakeFirst();
  if (!t) throw new ApiError("not_found", "No such trip.", { reason: "trip_not_found" });
  return t;
};
const driverZone = async (trx: Trx, driverId: string) => (await trx.selectFrom("drivers").select("zone_ids").where("driver_id", "=", driverId).executeTakeFirst())?.zone_ids?.[0] ?? null;

/* ---- (3) rider wallet credit: per rider, rolling 24 h; zone = the rider's place (last trip, else home zone) */
type WalletCreditInput = Parameters<typeof creditRiderWallet>[3];
export async function walletCreditGated(trx: Trx, who: Principal, riderId: string, body: WalletCreditInput & Gate, now: Date) {
  const { aware, secondFactor, ...rest } = body as WalletCreditInput & Gate & Record<string, unknown>;
  const place = await riderPlace(trx, riderId);
  return gated(trx, who, { action: WALLET_CREDIT_ACTION, targetType: "rider", targetId: riderId, zoneId: place?.zoneId ?? null, permission: "finance.edit", amountMinor: rest.amount.amountMinor, currency: rest.amount.currency, window: { kind: "day" }, payload: { ...rest, riderId } }, { aware, secondFactor }, now);
}
registerApprovalHandler(WALLET_CREDIT_ACTION, async (trx, payload, approvedBy, requestedBy, now) => {
  const { riderId, _requester, gateMinor, gateCurrency, ...body } = payload as Record<string, unknown> & { riderId: string };
  void _requester; void gateMinor; void gateCurrency;
  const current = laterApproval(approvedBy, requestedBy) ? (await trx.selectFrom("riders").select("version").where("rider_id", "=", riderId).executeTakeFirst())?.version : undefined;
  return creditRiderWallet(trx, requester(payload, requestedBy), riderId, { ...(body as WalletCreditInput), expectedVersion: current ?? (body as WalletCreditInput).expectedVersion }, now);
}, { ofPerson: true });

/* ---- (6) a payout made by hand: per driver, rolling 24 h; zone = the driver's zone; payout_changed at approval */
type PayoutCreateBody = { driverId: string; from: string; to: string; note?: string };
export async function payoutPreview(trx: Trx, body: PayoutCreateBody, now: Date): Promise<Array<{ amountMinor: number; currency: string }>> {
  const { from, to } = await insideCompany(trx, body.driverId, new Date(body.from), new Date(body.to));
  return dryRun(trx, async () => (await makePayouts(trx, { driverId: body.driverId, from, to, source: "manual", by: null }, now)).map((p) => ({ amountMinor: Number(p.amount_minor), currency: p.currency })).sort((a, b) => a.currency.localeCompare(b.currency)));
}
/**
 * The same payouts by their amounts and currencies, in any order (the stored preview does not keep its text form); a
 * preview that is not a list of amounts is never the same. If SPLIT_BY_PAYEE (payouts.ts) is ever on, this must carry the payee.
 */
function sameAmounts(made: readonly { amountMinor: number; currency: string }[], asked: unknown): boolean {
  if (!Array.isArray(asked)) return false;
  const key = (list: readonly ({ amountMinor?: unknown; currency?: unknown } | null)[]) => list.map((m) => `${String(m?.currency)} ${String(m?.amountMinor)}`).sort().join("|");
  return key(made) === key(asked);
}
class PayoutChanged extends Error {}
/** createPayout's check: the payouts really made are these, else PayoutChanged (who calls undoes what was made). */
const madeAs = (asked: unknown) => (made: PayoutRow[]) => {
  if (!sameAmounts(made.map((p) => ({ amountMinor: Number(p.amount_minor), currency: p.currency })), asked)) throw new PayoutChanged();
};
/**
 * The maximum is judged on a count, the payout is made after it, and his money can change in between: made is compared
 * with counted. Different = everything is undone (a used two-step code too) and it is counted and judged once more;
 * different again = the busy answer, nothing made.
 */
export async function payoutCreateGated(trx: Trx, who: Principal, body: PayoutCreateBody & Gate, now: Date) {
  const { aware, secondFactor, ...rest } = body;
  await driverInScope(trx, who, rest.driverId); // first: a request he could never be paid by is not filed
  for (let round = 0; round < 2; round++) {
    await sql`SAVEPOINT payout_judged`.execute(trx);
    try {
      return await countedAndMade(trx, who, rest, { aware, secondFactor }, now);
    } catch (error) {
      if (!(error instanceof PayoutChanged)) throw error;
      await sql`ROLLBACK TO SAVEPOINT payout_judged`.execute(trx);
    }
  }
  throw new ApiError("unavailable", "The server is busy. Try again in a moment.", { reason: "server_busy", retryAfterSeconds: 2 });
}
async function countedAndMade(trx: Trx, who: Principal, rest: PayoutCreateBody, { aware, secondFactor }: Gate, now: Date) {
  const preview = await payoutPreview(trx, rest, now);
  if (preview.length === 0) return { status: 201, body: await createPayout(trx, who, rest, now, madeAs(preview)) }; // its own "nothing to pay" answer
  const zoneId = await driverZone(trx, rest.driverId);
  // Each currency against its own maximum; the largest share of its maximum decides (one approval for the request).
  const over = await mostOver(trx, preview);
  const ran = await gated(trx, who, { action: PAYOUT_CREATE_ACTION, targetType: "driver", targetId: rest.driverId, zoneId, permission: "finance.edit", amountMinor: over.amountMinor, currency: over.currency, window: { kind: "day" }, payload: { ...rest, preview } }, { aware, secondFactor }, now);
  return ran.status === 200 ? { status: 201, body: ran.body } : ran;
}
registerApprovalHandler(PAYOUT_CREATE_ACTION, async (trx, payload, approvedBy, requestedBy, now) => {
  const body = payload as unknown as PayoutCreateBody & { preview?: unknown };
  // What a second admin approved is compared with the payouts that are really made, not with a count before them: his money
  // can change in between. Different = everything is undone. Made at once: payoutCreateGated undoes it and judges again.
  await sql`SAVEPOINT payout_by_hand`.execute(trx);
  try {
    return await createPayout(trx, requester(payload, requestedBy), { driverId: body.driverId, from: body.from, to: body.to, ...(body.note ? { note: body.note } : {}) }, now, madeAs(body.preview));
  } catch (error) {
    if (!(error instanceof PayoutChanged) || !laterApproval(approvedBy, requestedBy)) throw error;
    await sql`ROLLBACK TO SAVEPOINT payout_by_hand`.execute(trx);
    return reject("payout_changed", "The payout changed since it was asked. Ask again.");
  }
}, { ofPerson: true });

/** The currency whose amount is the largest share of its maximum (a currency without a maximum is always first). */
async function mostOver(trx: Trx, amounts: Array<{ amountMinor: number; currency: string }>): Promise<{ amountMinor: number; currency: string }> {
  const { approvalSettings } = await import("./secondApproval.js");
  const max = (await approvalSettings(trx)).maxMinor;
  const share = (a: { amountMinor: number; currency: string }) => (max[a.currency] ? Math.abs(a.amountMinor) / max[a.currency]! : Number.POSITIVE_INFINITY);
  return [...amounts].sort((a, b) => share(b) - share(a))[0]!;
}

/* ---- (7) the weekly payout run: one decision, no window; zone null (several zones) = only all-zones approvers */
type RunBody = Parameters<typeof approvePayoutRun>[2];
export async function payoutRunGated(trx: Trx, who: Principal, body: RunBody & Gate, now: Date) {
  const { aware, secondFactor, ...rest } = body;
  const preview = await dryRun(trx, () => approvePayoutRun(trx, who, rest, now)); // every check of the real approve (count, total, zones)
  const over = await mostOver(trx, preview.total);
  return gated(trx, who, { action: PAYOUT_RUN_ACTION, targetType: "payout", targetId: `${rest.country}:${new Date(rest.periodEnd).toISOString()}`, zoneId: null, permission: "finance.edit", amountMinor: over.amountMinor, currency: over.currency, window: { kind: "none" }, payload: { ...rest, count: preview.approved, total: preview.total } }, { aware, secondFactor }, now);
}
registerApprovalHandler(PAYOUT_RUN_ACTION, async (trx, payload, approvedBy, requestedBy, now) => {
  const { _requester, gateMinor, gateCurrency, count, total, ...body } = payload as Record<string, unknown>;
  void _requester; void gateMinor; void gateCurrency; void count; void total;
  try {
    return await approvePayoutRun(trx, requester(payload, requestedBy), body as unknown as RunBody, now);
  } catch (error) {
    // BQ-V38: the run as it is now must be the run that was asked (checked before anything is written). Approved at once: the
    // admin gets the refusal itself, 409 run_changed with the new numbers; only a request that waited is rejected.
    if (laterApproval(approvedBy, requestedBy) && error instanceof ApiError && error.options.reason === "run_changed") return reject("run_changed", "The run changed since it was asked. Ask again.");
    throw error;
  }
}, { everyZone: true });

/* ---- (10) payout adjustments: |amount| both ways, per driver rolling 24 h; zone = the driver's zone */
export async function payoutAdjustmentGated(trx: Trx, who: Principal, driverId: string, body: PayoutAdjustmentBody & Gate, now: Date) {
  const { aware, secondFactor, ...rest } = body;
  const ran = await gated(trx, who, { action: PAYOUT_ADJUSTMENT_ACTION, targetType: "driver", targetId: driverId, zoneId: await driverZone(trx, driverId), permission: "finance.edit", amountMinor: rest.amount.amountMinor, currency: rest.amount.currency, window: { kind: "day" }, payload: { ...rest, driverId } }, { aware, secondFactor }, now);
  return ran.status === 200 ? { status: 201, body: ran.body } : ran;
}
registerApprovalHandler(PAYOUT_ADJUSTMENT_ACTION, async (trx, payload, _by, requestedBy, now) => {
  const { driverId, _requester, gateMinor, gateCurrency, ...body } = payload as Record<string, unknown> & { driverId: string };
  void _requester; void gateMinor; void gateCurrency;
  return createPayoutAdjustment(trx, requester(payload, requestedBy), driverId, body as unknown as PayoutAdjustmentBody, now);
}, { ofPerson: true });

/* ---- (11) driver pay change: |change| both ways, per trip all time (with the fare / pay changes of trip.adjust) */
type DriverPayBody = Parameters<typeof adminDriverPay>[3];
export async function driverPayGated(trx: Trx, who: Principal, tripId: string, body: DriverPayBody & Gate, now: Date) {
  const { aware, secondFactor, ...rest } = body;
  const trip = await tripZone(trx, tripId);
  return gated(trx, who, { action: DRIVER_PAY_ACTION, family: TRIP_ADJUST_FAMILY, targetType: "trip", targetId: tripId, zoneId: trip.zone_id, permission: "finance.edit", amountMinor: rest.change.amountMinor, currency: rest.change.currency, window: { kind: "trip" }, payload: { ...rest, tripId } }, { aware, secondFactor }, now);
}
registerApprovalHandler(DRIVER_PAY_ACTION, async (trx, payload, approvedBy, requestedBy, now) => {
  const p = payload as Record<string, unknown> & DriverPayBody & { tripId: string };
  const version = (laterApproval(approvedBy, requestedBy) ? await tripVersion(trx, p.tripId) : undefined) ?? p.expectedVersion;
  return adminDriverPay(trx, requester(payload, requestedBy), p.tripId, { expectedVersion: version, change: p.change, reason: p.reason }, now);
});

/* ---- (12) driver bonus on a trip: the bonus, per trip all time */
type BonusBody = Parameters<typeof adminDriverBonus>[3];
export async function driverBonusGated(trx: Trx, who: Principal, tripId: string, body: BonusBody & Gate, now: Date) {
  const { aware, secondFactor, ...rest } = body;
  const trip = await tripZone(trx, tripId);
  return gated<Awaited<ReturnType<typeof adminDriverBonus>>>(trx, who, { action: DRIVER_BONUS_ACTION, targetType: "trip", targetId: tripId, zoneId: trip.zone_id, permission: "trips.intervene", amountMinor: rest.amount.amountMinor, currency: rest.amount.currency, window: { kind: "trip" }, payload: { ...rest, tripId } }, { aware, secondFactor }, now);
}
registerApprovalHandler(DRIVER_BONUS_ACTION, async (trx, payload, approvedBy, requestedBy, now) => {
  const { tripId, _requester, gateMinor, gateCurrency, ...body } = payload as Record<string, unknown> & { tripId: string };
  void _requester; void gateMinor; void gateCurrency;
  const version = (laterApproval(approvedBy, requestedBy) ? await tripVersion(trx, tripId) : undefined) ?? (body as BonusBody).expectedVersion;
  const { lostDriverId } = body as { lostDriverId?: string };
  if (lostDriverId) return adminLostDriverBonus(trx, requester(payload, requestedBy), tripId, { expectedVersion: version, amount: (body as BonusBody).amount, lostDriverId }, now);
  return adminDriverBonus(trx, requester(payload, requestedBy), tripId, { ...(body as BonusBody), expectedVersion: version }, now);
});

/**
 * v0.18.298 (contract.json#adminApproval.partB.bonusInside; M24, R14): a driver bonus INSIDE assign, radar group, cancel or
 * reassign: the same action name, so the same per-trip count, maximum and approver as the Driver bonus button. The trip
 * action never waits: when a second admin must decide, it runs without the bonus and the bonus waits alone (bonusApproval
 * in the answer). An older panel (no approvalAware) gets 409 admin_update_required and nothing moves.
 */
export type BonusInside = "assign" | "radar-group" | "cancel" | "reassign";
export async function withBonusGate<T>(trx: Trx, who: Principal, tripId: string, inside: BonusInside, gate: Gate, now: Date, run: (bonusGate: BonusGate) => Promise<T>): Promise<{ result: T; bonusApproval?: PendingApproval }> {
  let bonusApproval: PendingApproval | undefined;
  const bonusGate: BonusGate = async (trip, bonus) => {
    const { amountMinor, currency } = bonus.amount;
    const money = { amountMinor, currency, totalMinor: (await doneAndWaiting(trx, [DRIVER_BONUS_ACTION], tripId, currency, null, now)) + amountMinor, aware: gate.aware === true, secondFactor: gate.secondFactor };
    const { moneyGate } = await import("./secondApproval.js");
    const decision = await moneyGate(trx, who, "trips.intervene", trip.zone_id, money, now);
    const detail = { ...bonus, expectedVersion: trip.version, tripId, inside, gateMinor: amountMinor, gateCurrency: currency };
    const target = { targetType: "trip" as const, targetId: tripId, zoneId: trip.zone_id };
    if (decision === "file") {
      bonusApproval = await fileApproval(trx, who, { action: DRIVER_BONUS_ACTION, ...target, payload: asPayload(who, { ...detail, ...(bonus.lostDriverId ? {} : { moneyOnly: true }) }), approvePermission: "trips.intervene", money }, now);
      return false;
    }
    // The line the per-trip count reads, as the Driver bonus button writes it (runOrRequest).
    const own = decision === "self_approved";
    await audit(trx, { adminId: who.subjectId, action: own ? `${DRIVER_BONUS_ACTION}.self_approved_2fa` : DRIVER_BONUS_ACTION, ...target, detail: own ? { ...detail, amountMinor, totalMinor: money.totalMinor, currency } : { direct: true, ...detail }, at: now });
    return true;
  };
  const result = await run(bonusGate);
  return { result, ...(bonusApproval ? { bonusApproval } : {}) };
}

/* ---- (13) no-show reversal that gives the fee back (with or without the driver's share): the fee, once per trip */
type ReverseBody = Parameters<typeof adminReverseNoShow>[3];
export async function reverseNoShowGated(trx: Trx, who: Principal, tripId: string, body: ReverseBody & Gate, now: Date) {
  const { aware, secondFactor, ...rest } = body;
  const trip = await tripZone(trx, tripId);
  const fee = await trx.selectFrom("rider_fees").select(["amount_minor", "currency", "status"]).where("trip_id", "=", tripId).executeTakeFirst();
  const givesBack = fee && (fee.status === "owed" || fee.status === "paid") ? Number(fee.amount_minor) : 0;
  if (givesBack <= 0) return { status: 200, body: await adminReverseNoShow(trx, who, tripId, rest, now) };
  return gated<Awaited<ReturnType<typeof adminReverseNoShow>>>(trx, who, { action: REVERSE_NO_SHOW_ACTION, targetType: "trip", targetId: tripId, zoneId: trip.zone_id, permission: "trips.intervene", amountMinor: givesBack, currency: fee!.currency, window: { kind: "trip" }, payload: { ...rest, tripId } }, { aware, secondFactor }, now);
}
registerApprovalHandler(REVERSE_NO_SHOW_ACTION, async (trx, payload, approvedBy, requestedBy, now) => {
  const p = payload as Record<string, unknown> & ReverseBody & { tripId: string };
  const version = (laterApproval(approvedBy, requestedBy) ? await tripVersion(trx, p.tripId) : undefined) ?? p.expectedVersion;
  return adminReverseNoShow(trx, requester(payload, requestedBy), p.tripId, { expectedVersion: version, reason: p.reason, ...(p.takeBackDriverShare !== undefined ? { takeBackDriverShare: p.takeBackDriverShare } : {}) }, now);
});
