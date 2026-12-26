import { sql, type RawBuilder } from "kysely";
import type { Principal } from "../auth/guard.js";
import type { Executor } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { paidByRider } from "../payments/cardPays.js";
import { refuseOutsideZone } from "./moneyZone.js";

/**
 * The approvals page (v0.18.320, contract.json#adminApproval.page): the requests that wait and the history, and one
 * request's details. A request approved with the admin's own code has no row in approvals, only its audit line: it is
 * read from there (RECORDS). Read only: nothing here writes.
 */
type Money = { amountMinor: number; currency: string };
export type ApprovalStatus = "pending_approval" | "approved" | "rejected" | "expired";
export type ApprovalRow = {
  approval_id: string; action: string; target_type: string; target_id: string; payload: unknown; approve_permission: string; zone_id: string | null;
  status: ApprovalStatus; requested_by: string; requested_at: Date; expires_at: Date | null; decided_by: string | null; decided_at: Date | null;
  decision_note: string | null; amount_minor: string | number | null; currency: string | null;
  /** Approved with the admin's own code (from the audit). */
  own_code: boolean;
};

export type ApprovalView = {
  approvalId: string;
  action: string;
  targetType: string;
  targetId: string;
  status: ApprovalStatus;
  requestedBy: string;
  requestedByName?: string;
  requestedAt: string;
  expiresAt?: string;
  decidedBy?: string;
  decidedByName?: string;
  decidedAt?: string;
  decisionNote?: string;
  /** admin = an admin decided it; changed = approved, but the payout or run had changed, so the server rejected it. */
  closedBy?: "admin" | "changed";
  approvedWithOwnCode?: true;
  /** What the asker wrote. */
  reason?: string;
  /** v0.18.226 adminApproval: the money asked for. */
  amount?: Money;
  /** v0.18.319 (contract.json#adminApproval.moneyDirection): the driver gets the money or loses it; the amount has no sign. */
  moneyDirection?: "added" | "taken";
  reasonCode?: string;
  /** v0.18.226 Part B (Fable ruling 7): a weekly payout run shows its count and its total per currency (never added). */
  run?: { count: number; total: Money[] };
  /** Whom the money is about, the same as the details. */
  person?: { type: "rider" | "driver"; id: string; firstName?: string };
  /** A weekly payout run only: its country, the earliest start of its payouts (not known = left out) and the end of its period. */
  country?: string;
  periodStart?: string;
  periodEnd?: string;
};
type Person = NonNullable<ApprovalView["person"]>;

/** Every action that can wait for a second admin, with the permission that decides it (the routes that file them). */
const DECIDES: Record<string, string> = {
  "trip.refund": "approval.decide",
  "refund.paid": "approval.decide",
  "rider.fee_stripe_refund": "approval.decide",
  "trip.adjust": "approval.decide",
  "money.wallet_credit": "finance.edit",
  "money.payout_create": "finance.edit",
  "money.payout_run": "finance.edit",
  "money.payout_adjustment": "finance.edit",
  "money.driver_pay": "finance.edit",
  "money.driver_bonus": "trips.intervene",
  "money.reverse_no_show": "trips.intervene",
};
const OWN_CODE = ".self_approved_2fa";
const OWN_CODE_ID = "aud_";

/** The requests with, as one more kind of row, those approved with the admin's own code. */
const RECORDS = sql`(
  SELECT approval_id, action, target_type, target_id, payload, approve_permission, zone_id, status, requested_by, requested_at, expires_at, decided_by, decided_at, decision_note, amount_minor, currency, false AS own_code
    FROM approvals
  UNION ALL
  SELECT ${OWN_CODE_ID}::text || l.audit_id, d.action, l.target_type, l.target_id, l.detail, d.permission, l.zone_id, 'approved', l.admin_id, l.at, NULL, l.admin_id, l.at, NULL, (l.detail->>'amountMinor')::bigint, l.detail->>'currency', true
    FROM admin_audit l JOIN jsonb_each_text(${JSON.stringify(DECIDES)}::jsonb) AS d(action, permission) ON l.action = d.action || ${OWN_CODE}::text
   WHERE l.action = ANY(${Object.keys(DECIDES).map((a) => a + OWN_CODE)}::text[]) AND l.admin_id IS NOT NULL
) AS q`;

const all = (parts: RawBuilder<unknown>[]) => (parts.length ? sql.join(parts, sql` AND `) : sql`true`);
const asked = (who: Principal) => sql`q.requested_by = ${who.subjectId}`;
const inZones = (who: Principal) => (who.zones.includes("*") ? sql`true` : sql`q.zone_id = ANY(${who.zones}::text[])`);

/* ---------------------------------------------------------------- one request as the page shows it */

/** The asker's own words: his reason, or his note where the action has only a note. */
const wordsOf = (payload: unknown): string | null => {
  const p = (payload ?? {}) as { reason?: unknown; note?: unknown };
  for (const text of [p.reason, p.note]) if (typeof text === "string" && text.trim()) return text;
  return null;
};
const refundIdOf = (row: ApprovalRow): string | null => (row.action === "refund.paid" ? row.target_id : null);

const RIDER_RIDES = ["trip.refund", "money.reverse_no_show"];
const DRIVER_RIDES = ["trip.adjust", "money.driver_pay", "money.driver_bonus"];
const DRIVER_ONLY = ["money.payout_create", "money.payout_adjustment"];
const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
/** The ride a request names; a refund paid by hand names only its refund. */
const tripIdOf = (row: ApprovalRow, refund: { trip_id: string } | undefined): string | null =>
  refundIdOf(row) ? (refund?.trip_id ?? null) : [...RIDER_RIDES, ...DRIVER_RIDES, "rider.fee_stripe_refund"].includes(row.action) ? text((row.payload as { tripId?: unknown } | null)?.tripId) : null;

/** A bonus given while the trip was cancelled or reassigned is for the driver who lost it (adminApproval.partB.bonusInside), whoever has it now. */
const lostDriverOf = (row: ApprovalRow): string | null => (row.action === "money.driver_bonus" ? text((row.payload as { lostDriverId?: unknown } | null)?.lostDriverId) : null);

function personOf(row: ApprovalRow, ride: { rider_id: string; driver_id: string | null } | undefined): Person | null {
  if (row.action === "money.wallet_credit") return { type: "rider", id: row.target_id };
  if (DRIVER_ONLY.includes(row.action)) return { type: "driver", id: row.target_id };
  const lostDriver = lostDriverOf(row);
  if (lostDriver) return { type: "driver", id: lostDriver };
  if (!ride) return null;
  if (DRIVER_RIDES.includes(row.action)) return ride.driver_id ? { type: "driver", id: ride.driver_id } : null;
  return { type: "rider", id: ride.rider_id };
}

/**
 * The rows with the first names (never more) of the admins and of the person each is about and, for a refund paid by hand
 * without a note, the refund's reason. One read per kind for all the rows, never one per row.
 */
export async function approvalViews(ex: Executor, rows: readonly ApprovalRow[], now: Date): Promise<ApprovalView[]> {
  const unique = (ids: (string | null | undefined)[]) => [...new Set(ids.filter((id): id is string => !!id))];
  const adminIds = unique(rows.flatMap((r) => [r.requested_by, r.decided_by]));
  const admins = adminIds.length ? await ex.selectFrom("admins").select(["admin_id as id", "first_name"]).where("admin_id", "in", adminIds).execute() : [];
  const refundIds = unique(rows.map(refundIdOf));
  const refunds = new Map((refundIds.length ? await ex.selectFrom("refunds").select(["refund_id", "trip_id", "reason"]).where("refund_id", "in", refundIds).execute() : []).map((r) => [r.refund_id, r]));
  const refundOf = (row: ApprovalRow) => refunds.get(refundIdOf(row) ?? "");
  const tripIds = unique(rows.map((r) => tripIdOf(r, refundOf(r))));
  const rides = new Map((tripIds.length ? await ex.selectFrom("trips").select(["trip_id", "rider_id", "driver_id"]).where("trip_id", "in", tripIds).execute() : []).map((t) => [t.trip_id, t]));
  const people = rows.map((r) => personOf(r, rides.get(tripIdOf(r, refundOf(r)) ?? "")));
  const idsOf = (type: Person["type"]) => unique(people.map((p) => (p?.type === type ? p.id : null)));
  const [riderIds, driverIds] = [idsOf("rider"), idsOf("driver")];
  const riders = riderIds.length ? await ex.selectFrom("riders").select(["rider_id as id", "first_name"]).where("rider_id", "in", riderIds).execute() : [];
  const drivers = driverIds.length ? await ex.selectFrom("drivers").select(["driver_id as id", "first_name"]).where("driver_id", "in", driverIds).execute() : [];
  const named = (list: { id: string; first_name: string | null }[]) => new Map(list.flatMap((a) => (a.first_name?.trim() ? [[a.id, a.first_name] as const] : [])));
  const names = { admin: named(admins), rider: named(riders), driver: named(drivers) };
  const starts = await runStarts(ex, rows);
  return rows.map((row, i) => {
    const person = people[i];
    const firstName = person ? names[person.type].get(person.id) : undefined;
    return {
      ...view(row, now, names.admin, wordsOf(row.payload) ?? refundOf(row)?.reason ?? null),
      ...(person ? { person: { ...person, ...(firstName ? { firstName } : {}) } } : {}),
      ...(row.action === "money.payout_run" ? periodOf(row.payload, starts.get(row.approval_id)) : {}),
    };
  });
}
/** A weekly run's country and period: the end as it was asked, the start from its payouts. */
const periodOf = (payload: unknown, start: Date | undefined): Pick<ApprovalView, "country" | "periodStart" | "periodEnd"> => {
  const p = (payload ?? {}) as { country?: unknown; periodEnd?: unknown };
  const [country, end] = [text(p.country), text(p.periodEnd)];
  return { ...(country ? { country } : {}), ...(start ? { periodStart: start.toISOString() } : {}), ...(end && !Number.isNaN(Date.parse(end)) ? { periodEnd: new Date(end).toISOString() } : {}) };
};

/**
 * Which payouts each weekly run is about (approval_id, payout_id), for all the rows in one read: those kept with the
 * request (payoutIds), or, for a run approved before they were kept, the payouts that carry its approval (the same
 * moment, admin and period end). null = not known for any of them.
 */
function runPayouts(rows: readonly ApprovalRow[]): RawBuilder<unknown> | null {
  const kept: { run: string; payout: string }[] = [];
  const older: { run: string; at: Date; by: string; end: string }[] = [];
  for (const row of rows) {
    if (row.action !== "money.payout_run") continue;
    const p = (row.payload ?? {}) as { payoutIds?: unknown; periodEnd?: unknown };
    if (Array.isArray(p.payoutIds)) kept.push(...(p.payoutIds as string[]).map((payout) => ({ run: row.approval_id, payout })));
    else if (row.status === "approved" && row.decided_at && text(p.periodEnd)) older.push({ run: row.approval_id, at: row.decided_at, by: row.requested_by, end: text(p.periodEnd)! });
  }
  const parts: RawBuilder<unknown>[] = [];
  if (kept.length) parts.push(sql`SELECT k.run AS approval_id, k.payout AS payout_id FROM jsonb_to_recordset(${JSON.stringify(kept)}::jsonb) AS k(run text, payout text)`);
  if (older.length) parts.push(sql`SELECT o.run AS approval_id, x.payout_id FROM jsonb_to_recordset(${JSON.stringify(older)}::jsonb) AS o(run text, at timestamptz, by text, "end" timestamptz) JOIN payouts x ON x.approved_at = o.at AND x.approved_by = o.by AND x.period_end = o."end"`);
  return parts.length ? sql.join(parts, sql` UNION ALL `) : null;
}
/** The earliest period start of each run's payouts; a run without all of its payouts is left out: its start is not known. */
async function runStarts(ex: Executor, rows: readonly ApprovalRow[]): Promise<Map<string, Date>> {
  const payouts = runPayouts(rows);
  if (!payouts) return new Map();
  const counts = new Map(rows.map((r) => [r.approval_id, runOf(r.payload)?.count]));
  const found = await sql<{ approval_id: string; start: Date; n: number }>`SELECT r.approval_id, min(p.period_start) AS start, count(*)::int AS n FROM (${payouts}) r JOIN payouts p ON p.payout_id = r.payout_id GROUP BY r.approval_id`.execute(ex);
  return new Map(found.rows.flatMap((r) => (r.n === counts.get(r.approval_id) ? [[r.approval_id, r.start] as const] : [])));
}

/** A handler that finds the payout or run changed rejects it with this at the start of the note (moneyApprovals.ts). */
const changed = (row: ApprovalRow): boolean => row.status === "rejected" && ((row.action === "money.payout_create" && !!row.decision_note?.startsWith("payout_changed: ")) || (row.action === "money.payout_run" && !!row.decision_note?.startsWith("run_changed: ")));

function view(row: ApprovalRow, now: Date, names: ReadonlyMap<string, string>, reason: string | null): ApprovalView {
  // A pending approval past its 24 h shows as expired, whether or not anything rewrote the row yet.
  const status = row.status === "pending_approval" && row.expires_at !== null && row.expires_at.getTime() <= now.getTime() ? "expired" : row.status;
  const direction = directionOf(row.action, row.payload);
  const reasonCode = reasonCodeOf(row.payload);
  const run = runOf(row.payload);
  const [askerName, deciderName] = [names.get(row.requested_by), names.get(row.decided_by ?? "")];
  return {
    approvalId: row.approval_id,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    status,
    requestedBy: row.requested_by,
    ...(askerName ? { requestedByName: askerName } : {}),
    requestedAt: row.requested_at.toISOString(),
    ...(row.expires_at ? { expiresAt: row.expires_at.toISOString() } : {}),
    ...(row.decided_by ? { decidedBy: row.decided_by } : {}),
    ...(deciderName ? { decidedByName: deciderName } : {}),
    ...(row.decided_at ? { decidedAt: row.decided_at.toISOString() } : {}),
    ...(row.decision_note ? { decisionNote: row.decision_note } : {}),
    ...(status === "approved" || status === "rejected" ? { closedBy: changed(row) ? ("changed" as const) : ("admin" as const) } : {}),
    ...(row.own_code ? { approvedWithOwnCode: true as const } : {}),
    ...(reason ? { reason } : {}),
    ...(row.amount_minor !== null && row.currency ? { amount: { amountMinor: Number(row.amount_minor), currency: row.currency } } : {}),
    ...(direction ? { moneyDirection: direction } : {}),
    // v0.18.226 P1 step 5 (finish.refund.reasons.approval): the refund's reason pick, shown in the queue (never changed there).
    ...(reasonCode ? { reasonCode } : {}),
    ...(run ? { run } : {}),
  };
}

/**
 * v0.18.319: read from the kept request, so one that was already waiting says it too. Not a number, or no change = not
 * known: the field is left out, never guessed.
 */
const directionOf = (action: string, payload: unknown): ApprovalView["moneyDirection"] | null => {
  const p = (payload ?? {}) as Record<string, { amountMinor?: unknown } | undefined>;
  const minor = (key: string) => (typeof p[key]?.amountMinor === "number" ? (p[key].amountMinor as number) : Number.NaN);
  const change = action === "money.payout_adjustment" ? minor("amount") : action === "money.driver_pay" ? minor("change") : action === "trip.adjust" ? minor("after") - minor("before") : Number.NaN;
  return change > 0 ? "added" : change < 0 ? "taken" : null;
};
const runOf = (payload: unknown): ApprovalView["run"] | null => {
  const p = payload as { count?: unknown; total?: unknown } | null;
  if (typeof p?.count !== "number" || !Array.isArray(p.total)) return null;
  const total = p.total.filter((m): m is { amountMinor: number; currency: string } => typeof m?.amountMinor === "number" && typeof m?.currency === "string").map((m) => ({ amountMinor: m.amountMinor, currency: m.currency }));
  return { count: p.count, total };
};
const reasonCodeOf = (payload: unknown): string | null => {
  const code = (payload as { reasonCode?: unknown } | null)?.reasonCode;
  return code === "driver_fault" || code === "movera_fault" || code === "goodwill" ? code : null;
};

/* ---------------------------------------------------------------- the list and the history */

const STATUSES: readonly string[] = ["pending_approval", "approved", "rejected", "expired"];

/** The request's own permission (a Super admin has every one), as refuseWhoCannotDecide. */
const mayDecide = (who: Principal) => (who.role === "super" ? sql`true` : sql`q.approve_permission = ANY(${who.perms ?? []}::text[])`);

/** GET /admin/approvals: newest first, cursor = the last row's (requestedAt, approvalId). */
export async function listApprovals(
  db: Executor,
  who: Principal,
  input: { statuses?: string[]; targetType?: string; cursor?: string; limit: number },
  now: Date,
): Promise<{ items: ApprovalView[]; nextCursor: string | null }> {
  const statuses = input.statuses ?? [];
  for (const status of statuses) if (!STATUSES.includes(status)) throw badRequest(`Unknown status ${status}.`, "invalid_query");
  // What he may decide (owner 2026-12-25: its own permission and its zones; without a zone an admin of every zone) and
  // what he asked for; without approval.decide only the latter.
  const where = [(who.perms ?? []).includes("approval.decide") ? sql`((${inZones(who)} AND ${mayDecide(who)}) OR ${asked(who)})` : asked(who)];
  if (input.targetType) where.push(sql`q.target_type = ${input.targetType}`);
  if (statuses.length > 0) {
    where.push(sql`(CASE WHEN q.status = 'pending_approval' AND q.expires_at <= ${now} THEN 'expired' ELSE q.status END) = ANY(${statuses}::text[])`);
    // Its audit lines are read only when approved ones are asked for.
    if (!statuses.includes("approved")) where.push(sql`NOT q.own_code`);
  }
  if (input.cursor) {
    const [at, id] = Buffer.from(input.cursor, "base64url").toString("utf8").split("|");
    if (!at || !id || Number.isNaN(Date.parse(at))) throw badRequest("The cursor is not valid.", "invalid_cursor");
    where.push(sql`(q.requested_at, q.approval_id) < (${new Date(at)}, ${id})`);
  }
  const { rows } = await sql<ApprovalRow>`SELECT q.* FROM ${RECORDS} WHERE ${all(where)} ORDER BY q.requested_at DESC, q.approval_id DESC LIMIT ${input.limit + 1}`.execute(db);
  const page = rows.slice(0, input.limit);
  const last = page[page.length - 1];
  return {
    items: await approvalViews(db, page, now),
    nextCursor: rows.length > input.limit && last ? Buffer.from(`${last.requested_at.toISOString()}|${last.approval_id}`).toString("base64url") : null,
  };
}

/* ---------------------------------------------------------------- one request's details */

/** 403 unless the admin may decide this request: its own permission (a Super admin has every one) and its zone. */
export function refuseWhoCannotDecide(who: Principal, row: Pick<ApprovalRow, "approve_permission" | "zone_id">): void {
  if (who.role !== "super" && !(who.perms ?? []).includes(row.approve_permission)) {
    throw new ApiError("forbidden", "You do not have permission to decide this.", { reason: "missing_permission" });
  }
  // contract.json#adminApproval.approve: his zones cover the request; one without a zone needs an admin of every zone.
  refuseOutsideZone(who, row.zone_id);
}

/** The ride a request is about; null = none (or the ride is gone). */
async function rideOf(ex: Executor, row: ApprovalRow) {
  const refundId = refundIdOf(row);
  const refund = refundId ? await ex.selectFrom("refunds").select("trip_id").where("refund_id", "=", refundId).executeTakeFirst() : undefined;
  const tripId = tripIdOf(row, refund);
  return tripId ? ((await ex.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirst()) ?? null) : null;
}
type Ride = NonNullable<Awaited<ReturnType<typeof rideOf>>>;

const addressOf = (place: unknown): string | null => text((place as { address?: unknown } | null)?.address);
function rideView(ride: Ride) {
  const money = (minor: number | string): Money => ({ amountMinor: Number(minor), currency: ride.currency });
  const [from, to] = [addressOf(ride.pickup), addressOf(ride.dropoff)];
  return {
    tripId: ride.trip_id,
    at: (ride.scheduled_at ?? ride.created_at).toISOString(),
    status: ride.status,
    ...(from ? { pickupAddress: from } : {}),
    ...(to ? { dropoffAddress: to } : {}),
    price: money(ride.fare_minor),
    paidByRider: money(paidByRider(ride)),
    paymentMethod: ride.payment_method,
    ...(ride.payment_status ? { paymentStatus: ride.payment_status } : {}),
    refunded: money(ride.refunded_minor),
  };
}

/** Refunds only: the driver when the reason pick is his fault, else Movera (finish.refund.reasons). */
async function payerOf(ex: Executor, row: ApprovalRow): Promise<"driver" | "movera" | null> {
  if (row.action === "trip.refund") {
    const p = (row.payload ?? {}) as { reasonCode?: unknown; fromDriver?: unknown };
    return (p.reasonCode ? p.reasonCode === "driver_fault" : p.fromDriver === true) ? "driver" : "movera";
  }
  const refundId = refundIdOf(row);
  if (!refundId) return null;
  const refund = await ex.selectFrom("refunds").select("from_driver").where("refund_id", "=", refundId).executeTakeFirst();
  return refund ? (refund.from_driver ? "driver" : "movera") : null;
}

/** The payouts of a weekly run (runPayouts). Not known = no items, complete false. */
async function payoutsOf(ex: Executor, row: ApprovalRow) {
  const run = row.action === "money.payout_run" ? runOf(row.payload) : null;
  if (!run) return null;
  const known = runPayouts([row]);
  if (!known) return { items: [], total: run.total, complete: false };
  const { rows: payouts } = await sql<{ payout_id: string; driver_id: string; first_name: string; trip_count: number; amount_minor: string | number; currency: string; status: string }>`
    SELECT p.payout_id, p.driver_id, d.first_name, p.trip_count, p.amount_minor, p.currency, p.status
      FROM (${known}) r JOIN payouts p ON p.payout_id = r.payout_id JOIN drivers d ON d.driver_id = p.driver_id
     ORDER BY d.first_name, p.payout_id`.execute(ex);
  return {
    items: payouts.map((p) => ({ payoutId: p.payout_id, driverId: p.driver_id, ...(p.first_name.trim() ? { driverFirstName: p.first_name } : {}), rides: p.trip_count, amount: { amountMinor: Number(p.amount_minor), currency: p.currency }, status: p.status })),
    total: run.total,
    complete: payouts.length === run.count,
  };
}

const EARLIER = 20;
/** Requests about the same person asked before this one, newest first: only those this admin may read himself. */
async function earlierOf(ex: Executor, who: Principal, row: ApprovalRow, person: Person | null, now: Date) {
  if (!person) return { items: [], more: false };
  const trips = (actions: string[], column: "rider_id" | "driver_id") => sql`(q.action = ANY(${actions}::text[]) AND q.payload->>'tripId' IN (SELECT trip_id FROM trips WHERE ${sql.ref(column)} = ${person.id}))`;
  // The same rule as lostDriverOf.
  const forLostDriver = sql`(q.action = 'money.driver_bonus' AND COALESCE(q.payload->>'lostDriverId', '') <> '')`;
  const about = person.type === "rider"
    ? sql`((q.action = 'money.wallet_credit' AND q.target_id = ${person.id}) OR ${trips([...RIDER_RIDES, "rider.fee_stripe_refund"], "rider_id")} OR (q.action = 'refund.paid' AND q.target_id IN (SELECT refund_id FROM refunds WHERE rider_id = ${person.id})))`
    : sql`((q.action = ANY(${DRIVER_ONLY}::text[]) AND q.target_id = ${person.id}) OR (${trips(DRIVER_RIDES, "driver_id")} AND NOT ${forLostDriver}) OR (${forLostDriver} AND q.payload->>'lostDriverId' = ${person.id}))`;
  const { rows } = await sql<ApprovalRow>`
    SELECT q.* FROM ${RECORDS}
     WHERE ${about} AND (q.requested_at, q.approval_id) < (${row.requested_at}, ${row.approval_id}) AND ((${inZones(who)} AND ${mayDecide(who)}) OR ${asked(who)})
     ORDER BY q.requested_at DESC, q.approval_id DESC LIMIT ${EARLIER + 1}`.execute(ex);
  return { items: await approvalViews(ex, rows.slice(0, EARLIER), now), more: rows.length > EARLIER };
}

/** GET /admin/approvals/{approvalId}: for exactly who may decide the request, and for who asked for it. */
export async function approvalDetails(ex: Executor, who: Principal, approvalId: string, now: Date) {
  const row = (await sql<ApprovalRow>`SELECT q.* FROM ${RECORDS} WHERE q.approval_id = ${approvalId}`.execute(ex)).rows[0];
  if (row === undefined) throw new ApiError("not_found", "No such approval.", { reason: "approval_not_found" });
  if (row.requested_by !== who.subjectId) refuseWhoCannotDecide(who, row);
  const ride = await rideOf(ex, row);
  const approval = (await approvalViews(ex, [row], now))[0]!;
  const person = approval.person ?? null;
  const [payer, payouts] = [await payerOf(ex, row), await payoutsOf(ex, row)];
  return {
    approval,
    ...(person ? { person } : {}),
    ...(ride ? { ride: rideView(ride) } : {}),
    ...(payer ? { payer } : {}),
    ...(payouts ? { payouts } : {}),
    earlier: await earlierOf(ex, who, row, person, now),
  };
}
