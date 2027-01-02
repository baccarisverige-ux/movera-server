import { sql } from "kysely";
import type { Db, Trx } from "../db/db.js";
import type { ApprovalsTable } from "../db/schema.js";
import type { Principal } from "../auth/guard.js";
import { adminCoversZone } from "../auth/guard.js";
import { ApiError, badRequest } from "../http/errors.js";
import { newId } from "../ids.js";
import { audit } from "./audit.js";
import type { Selectable } from "kysely";
import type { MoneyGate } from "./secondApproval.js";
import { inCountriesOf, requireCountry } from "../promotions/scope.js";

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
/** Actions whose request belongs to a whole country (payload.country), not to a zone: seen and decided only by its admins. */
const countryActions = new Set<string>();
/** Actions that cover several zones (filed with no zone): only an admin of every zone sees and decides them. */
const everyZoneActions = new Set<string>();
/** Money of one driver or rider: filed without a zone it belongs to the all-zones admins, until the driver has his zone. */
const personActions = new Set<string>();

export function registerApprovalHandler(action: string, handler: ApprovalHandler, options: { ofCountry?: boolean; everyZone?: boolean; ofPerson?: boolean } = {}): void {
  handlers.set(action, handler);
  if (options.ofCountry === true) countryActions.add(action);
  if (options.everyZone === true) everyZoneActions.add(action);
  if (options.ofPerson === true) personActions.add(action);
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

export type ApprovalView = {
  approvalId: string;
  action: string;
  targetType: string;
  targetId: string;
  status: "pending_approval" | "approved" | "rejected" | "expired";
  requestedBy: string;
  requestedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
  /** v0.18.226 adminApproval: the money asked for. */
  amount?: { amountMinor: number; currency: string };
  reasonCode?: string;
  /** v0.18.226 Part B (Fable ruling 7): a weekly payout run shows its count and its total per currency (never added).
   *  v0.18.352: so does a payout by hand that makes more than one payout (one per currency). */
  run?: { count: number; total: { amountMinor: number; currency: string }[] };
};

function view(row: Selectable<ApprovalsTable>, now: Date): ApprovalView {
  // A pending approval past its 24 h shows as expired, whether or not anything rewrote the row yet.
  const status = row.status === "pending_approval" && row.expires_at.getTime() <= now.getTime() ? "expired" : row.status;
  return {
    approvalId: row.approval_id,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    status,
    requestedBy: row.requested_by,
    requestedAt: row.requested_at.toISOString(),
    ...(row.decided_by ? { decidedBy: row.decided_by } : {}),
    ...(row.decided_at ? { decidedAt: row.decided_at.toISOString() } : {}),
    ...(row.decision_note ? { decisionNote: row.decision_note } : {}),
    ...(row.amount_minor !== null && row.amount_minor !== undefined && row.currency ? { amount: { amountMinor: Number(row.amount_minor), currency: row.currency } } : {}),
    // v0.18.226 P1 step 5 (finish.refund.reasons.approval): the refund's reason pick, shown in the queue (never changed there).
    ...(reasonCodeOf(row.payload) ? { reasonCode: reasonCodeOf(row.payload)! } : {}),
    ...(runOf(row) ? { run: runOf(row)! } : {}),
  };
}
type Amount = { amountMinor: number; currency: string };
const isAmount = (m: unknown): m is Amount => typeof (m as Amount | null)?.amountMinor === "number" && typeof (m as Amount | null)?.currency === "string";
const plain = (m: Amount): Amount => ({ amountMinor: m.amountMinor, currency: m.currency });
const runOf = (row: Pick<Selectable<ApprovalsTable>, "action" | "payload">): ApprovalView["run"] | null => {
  const p = row.payload as { count?: unknown; total?: unknown; preview?: unknown } | null;
  // A payout by hand (moneyApprovals.ts PAYOUT_CREATE_ACTION): `amount` names one currency, the approval makes them all.
  // A stored preview that is not whole shows nothing (its approval is rejected), never a part.
  if (row.action === "money.payout_create") return Array.isArray(p?.preview) && p.preview.length > 1 && p.preview.every(isAmount) ? { count: p.preview.length, total: p.preview.map(plain) } : null;
  if (typeof p?.count !== "number" || !Array.isArray(p.total)) return null;
  return { count: p.count, total: p.total.filter(isAmount).map(plain) };
};
const reasonCodeOf = (payload: unknown): string | null => {
  const code = (payload as { reasonCode?: unknown } | null)?.reasonCode;
  return code === "driver_fault" || code === "movera_fault" || code === "goodwill" ? code : null;
};

export async function decideApproval(trx: Trx, who: Principal, approvalId: string, decision: "approve" | "reject", note: string | undefined, now: Date): Promise<ApprovalView> {
  {
    const row = await trx.selectFrom("approvals").selectAll().where("approval_id", "=", approvalId).forUpdate().executeTakeFirst();
    if (row === undefined) throw new ApiError("not_found", "No such approval.", { reason: "approval_not_found" });
    // First, so nothing about it is told; who asked hears the own-request answer below. Both ways, approve and reject. The
    // country is read from the stored request, so one filed earlier follows it too.
    if (countryActions.has(row.action) && row.requested_by !== who.subjectId) await requireCountry(trx, who, String((row.payload as { country?: unknown }).country ?? ""));
    if (everyZoneActions.has(row.action) && !who.zones.includes("*") && row.requested_by !== who.subjectId) throw new ApiError("forbidden", "This zone is outside your scope.", { reason: "zone_out_of_scope" });
    const noZone = personActions.has(row.action) && row.zone_id === null;
    const driverZone = noZone && row.target_type === "driver" ? (await trx.selectFrom("drivers").select("zone_ids").where("driver_id", "=", row.target_id).executeTakeFirst())?.zone_ids[0] : undefined;
    if (noZone && row.requested_by !== who.subjectId && !(driverZone ? adminCoversZone(who, driverZone) : who.zones.includes("*"))) throw new ApiError("forbidden", "This zone is outside your scope.", { reason: "zone_out_of_scope" });
    const current = view(row, now);
    if (current.status !== "pending_approval") throw new ApiError("conflict", `This approval is already ${current.status}.`, { reason: `approval_${current.status}` });
    if (row.requested_by === who.subjectId) throw new ApiError("forbidden", "A second admin must decide your own request.", { reason: "own_request" });
    // An approval filed before v0.7.2 is still decided by an admin with its permission (a Super admin has every one).
    if (who.role !== "super" && !(who.perms ?? []).includes(row.approve_permission)) {
      throw new ApiError("forbidden", "You do not have permission to decide this.", { reason: "missing_permission" });
    }
    if (row.zone_id !== null && !adminCoversZone(who, row.zone_id)) throw new ApiError("forbidden", "This zone is outside your scope.", { reason: "zone_out_of_scope" });
    let approvedResult: unknown;
    if (decision === "approve") {
      const handler = handlers.get(row.action);
      if (handler === undefined) throw new Error(`No approval handler for ${row.action}`);
      const payload = row.payload as Record<string, unknown>;
      // A driver who (still) has no zone: only an all-zones admin came this far, and the change runs with that reach, also
      // when an admin of one country asked for it earlier. Any other request runs with the asker's zones.
      const reach = noZone && row.target_type === "driver" && !driverZone ? { ...payload, _requester: { ...(payload["_requester"] as object | undefined), zones: who.zones } } : payload;
      approvedResult = await handler(trx, reach, who.subjectId, row.requested_by, now);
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
    return view({ ...row, status, decided_by: who.subjectId, decided_at: now, decision_note: note ?? null }, now);
  }
}

const STATUSES = ["pending_approval", "approved", "rejected", "expired"] as const;

/** GET /admin/approvals: newest first, cursor = the last row's (requestedAt, approvalId). */
export async function listApprovals(
  db: Db,
  who: Principal,
  input: { statuses?: string[]; targetType?: string; cursor?: string; limit: number },
  now: Date,
): Promise<{ items: ApprovalView[]; nextCursor: string | null }> {
  const statuses = input.statuses ?? [];
  for (const status of statuses) if (!(STATUSES as readonly string[]).includes(status)) throw badRequest(`Unknown status ${status}.`, "invalid_query");
  let query = db.selectFrom("approvals").selectAll();
  // Like every admin list: only the admin's zones (an approval with no zone is for everyone who may decide).
  if (!who.zones.includes("*")) query = query.where((eb) => eb.or([eb("zone_id", "is", null), eb("zone_id", "in", who.zones.length ? who.zones : ["-"])]));
  // A country's request: its admins, and who asked for it.
  if (!who.zones.includes("*") && countryActions.size > 0) {
    query = query.where((eb) => eb.or([eb("action", "not in", [...countryActions]), eb("requested_by", "=", who.subjectId), inCountriesOf(who, sql`approvals.payload->>'country'`)]));
  }
  // An action of several zones: the admins of every zone, and who asked for it.
  if (!who.zones.includes("*") && everyZoneActions.size > 0) query = query.where((eb) => eb.or([eb("action", "not in", [...everyZoneActions]), eb("requested_by", "=", who.subjectId)]));
  // Money of a driver or rider filed without a zone: the admins of the zone the driver has now, and who asked for it.
  if (!who.zones.includes("*") && personActions.size > 0) {
    query = query.where((eb) => eb.or([
      eb("action", "not in", [...personActions]),
      eb("zone_id", "is not", null),
      eb("requested_by", "=", who.subjectId),
      sql<boolean>`(target_type = 'driver' AND EXISTS (SELECT 1 FROM drivers d WHERE d.driver_id = approvals.target_id AND d.zone_ids[1] = ANY(${sql.val(who.zones)}::text[])))`,
    ]));
  }
  if (input.targetType) query = query.where("target_type", "=", input.targetType as Selectable<ApprovalsTable>["target_type"]);
  if (statuses.length > 0) {
    const wantExpired = statuses.includes("expired");
    const wantPending = statuses.includes("pending_approval");
    const stored = statuses.filter((s) => s !== "expired" && s !== "pending_approval") as Array<"approved" | "rejected">;
    query = query.where((eb) =>
      eb.or([
        ...(stored.length ? [eb("status", "in", stored)] : []),
        ...(wantPending ? [eb.and([eb("status", "=", "pending_approval"), eb("expires_at", ">", now)])] : []),
        ...(wantExpired ? [eb("status", "=", "expired"), eb.and([eb("status", "=", "pending_approval"), eb("expires_at", "<=", now)])] : []),
      ]),
    );
  }
  if (input.cursor) {
    const [at, id] = Buffer.from(input.cursor, "base64url").toString("utf8").split("|");
    if (!at || !id || Number.isNaN(Date.parse(at))) throw badRequest("The cursor is not valid.", "invalid_cursor");
    query = query.where(sql<boolean>`(requested_at, approval_id) < (${new Date(at)}, ${id})`);
  }
  const rows = await query.orderBy("requested_at", "desc").orderBy("approval_id", "desc").limit(input.limit + 1).execute();
  const page = rows.slice(0, input.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((row) => view(row, now)),
    nextCursor: rows.length > input.limit && last ? Buffer.from(`${last.requested_at.toISOString()}|${last.approval_id}`).toString("base64url") : null,
  };
}
