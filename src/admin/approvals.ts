import type { Trx } from "../db/db.js";
import type { ApprovalsTable } from "../db/schema.js";
import type { Principal } from "../auth/guard.js";
import { ApiError } from "../http/errors.js";
import { newId } from "../ids.js";
import { audit } from "./audit.js";
import { approvalViews, refuseWhoCannotDecide, type ApprovalView } from "./approvalsPage.js";
import type { Selectable } from "kysely";
import type { MoneyGate } from "./secondApproval.js";

/**
 * The two-person rule (contract §3.1). A Super admin's big change runs at once and is audited (owner decision 14);
 * anyone else's waits as an approval that a different admin with the approve permission decides. The change runs
 * through a handler registered per action, inside the approver's transaction.
 */

export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

export type ApprovalHandler = (trx: Trx, payload: Record<string, unknown>, approvedBy: string | null, requestedBy: string, now: Date) => Promise<unknown>;

export type ApprovalRequest = {
  action: string;
  targetType: Selectable<ApprovalsTable>["target_type"];
  targetId: string;
  zoneId: string | null;
  payload: Record<string, unknown>;
  approvePermission: string;
  /** v0.18.226 (contract.json#adminApproval): a money action — held above the maximum, see secondApproval.ts moneyGate. */
  money?: MoneyGate;
};

export type PendingApproval = { status: "pending_approval"; approvalId: string; action: string; targetId: string; requestedAt: string };

export type RunOutcome<T> = { ran: true; result: T } | { ran: false; pending: PendingApproval };

const handlers = new Map<string, ApprovalHandler>();

export function registerApprovalHandler(action: string, handler: ApprovalHandler): void {
  handlers.set(action, handler);
}

/** What a change reports for its audit line: the app documents a pricing publish rewrote, a restored version. */
function resultDetail(result: unknown): Record<string, unknown> {
  if (result === null || typeof result !== "object") return {};
  const r = result as { appDocuments?: unknown; restoredFrom?: unknown; version?: unknown };
  return { ...(r.appDocuments !== undefined ? { appDocuments: r.appDocuments, version: r.version } : {}), ...(r.restoredFrom !== undefined ? { restoredFrom: r.restoredFrom } : {}) };
}

/** v0.7.2 (owner 2026-10-28, one admin is enough everywhere): every admin runs the change at once, written in the audit. */
export const isApprovalExempt = (_who: Principal) => true;

/**
 * Fable step 7 (i): an audit line never stores who asked's zones / role / permissions. The approval payload keeps them
 * (the handler re-checks them when a second admin approves later); the audit gets the payload without them.
 */
const auditable = (payload: Record<string, unknown>): Record<string, unknown> => {
  const { _requester, ...rest } = payload;
  void _requester;
  return rest;
};

/** Runs the change now for an approval-exempt admin, otherwise files it for a second admin. */
export async function runOrRequest<T>(trx: Trx, who: Principal, request: ApprovalRequest, now: Date): Promise<RunOutcome<T>> {
  const handler = handlers.get(request.action);
  if (handler === undefined) throw new Error(`No approval handler for ${request.action}`);
  {
    // v0.18.226 adminApproval: a money action runs at once only within the maximum (or switch OFF), or self-approved
    // with a fresh two-step code when no other admin could approve; else it waits for a second admin.
    // Loaded here, not at import: secondApproval.ts imports this file (and the money modules) back.
    const decision = request.money ? await (await import("./secondApproval.js")).moneyGate(trx, who, request.approvePermission, request.zoneId, request.money, now) : isApprovalExempt(who) ? "run" : "file";
    if (decision === "self_approved") {
      const result = (await handler(trx, request.payload, who.subjectId, who.subjectId, now)) as T;
      await audit(trx, { adminId: who.subjectId, action: `${request.action}.self_approved_2fa`, targetType: request.targetType, targetId: request.targetId, zoneId: request.zoneId, detail: { ...auditable(request.payload), ...(request.money ? { amountMinor: request.money.amountMinor, totalMinor: request.money.totalMinor, currency: request.money.currency } : {}), ...resultDetail(result) }, at: now });
      return { ran: true as const, result };
    }
    if (decision === "run") {
      const result = (await handler(trx, request.payload, null, who.subjectId, now)) as T;
      // v0.7.1 (contract.json#pricingHistory): one line per publish, with what the publish did (the app documents it rewrote).
      await audit(trx, { adminId: who.subjectId, action: request.action, targetType: request.targetType, targetId: request.targetId, zoneId: request.zoneId, detail: { direct: true, ...auditable(request.payload), ...resultDetail(result) }, at: now });
      return { ran: true as const, result };
    }
    return { ran: false as const, pending: await fileApproval(trx, who, request, now) };
  }
}

/**
 * Files a change for a second admin. v0.7.2: no route does this any more (one admin is enough); it is kept so the
 * approvals filed before v0.7.2 can still be listed and decided, and tests can make one.
 */
export async function fileApproval(trx: Trx, who: Principal, request: ApprovalRequest, now: Date): Promise<PendingApproval> {
  {
    const approvalId = newId("apr", now.getTime());
    await trx
      .insertInto("approvals")
      .values({
        approval_id: approvalId,
        action: request.action,
        target_type: request.targetType,
        target_id: request.targetId,
        payload: JSON.stringify(request.payload),
        approve_permission: request.approvePermission,
        zone_id: request.zoneId,
        requested_by: who.subjectId,
        requested_at: now,
        expires_at: new Date(now.getTime() + APPROVAL_TTL_MS),
        decided_by: null,
        decided_at: null,
        decision_note: null,
        ...(request.money ? { amount_minor: request.money.amountMinor, currency: request.money.currency } : {}),
      })
      .execute();
    await audit(trx, { adminId: who.subjectId, action: `${request.action}.requested`, targetType: request.targetType, targetId: request.targetId, zoneId: request.zoneId, detail: { approvalId, ...auditable(request.payload) }, at: now });
    return { status: "pending_approval" as const, approvalId, action: request.action, targetId: request.targetId, requestedAt: now.toISOString() };
  }
}

export async function decideApproval(trx: Trx, who: Principal, approvalId: string, decision: "approve" | "reject", note: string | undefined, now: Date): Promise<ApprovalView> {
  {
    const row = await trx.selectFrom("approvals").selectAll().where("approval_id", "=", approvalId).forUpdate().executeTakeFirst();
    if (row === undefined) throw new ApiError("not_found", "No such approval.", { reason: "approval_not_found" });
    const shown = async (as: typeof row) => (await approvalViews(trx, [{ ...as, own_code: false }], now))[0]!;
    const current = await shown(row);
    if (current.status !== "pending_approval") throw new ApiError("conflict", `This approval is already ${current.status}.`, { reason: `approval_${current.status}` });
    if (row.requested_by === who.subjectId) throw new ApiError("forbidden", "A second admin must decide your own request.", { reason: "own_request" });
    // An approval filed before v0.7.2 is still decided by an admin with its permission (a Super admin has every one).
    refuseWhoCannotDecide(who, row);
    let approvedResult: unknown;
    if (decision === "approve") {
      const handler = handlers.get(row.action);
      if (handler === undefined) throw new Error(`No approval handler for ${row.action}`);
      approvedResult = await handler(trx, row.payload as Record<string, unknown>, who.subjectId, row.requested_by, now);
    }
    // v0.18.226 Part B: a handler that finds the request no longer true (a payout run / payout that changed) rejects it
    // with the reason as the note (nothing was written); both the approver and the requester see it.
    const refused = (approvedResult as { rejectApproval?: { reason: string; message: string } } | undefined)?.rejectApproval;
    if (refused) note = `${refused.reason}: ${refused.message}`;
    const status = decision === "approve" && !refused ? "approved" : "rejected";
    await trx
      .updateTable("approvals")
      .set({ status, decided_by: who.subjectId, decided_at: now, decision_note: note ?? null })
      .where("approval_id", "=", approvalId)
      .execute();
    await audit(trx, { adminId: who.subjectId, action: `${row.action}.${status}`, targetType: row.target_type, targetId: row.target_id, zoneId: row.zone_id, detail: { approvalId, note, ...resultDetail(approvedResult) }, at: now });
    return shown({ ...row, status, decided_by: who.subjectId, decided_at: now, decision_note: note ?? null });
  }
}
