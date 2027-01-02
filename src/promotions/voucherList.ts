import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import { badRequest } from "../http/errors.js";
import { inCountriesOf } from "./scope.js";
import type { VoucherRow } from "./vouchers.js";

/**
 * v0.18.213 draft (contract.json#promotions.vouchers.list; supervisor 2026-12-09, owner-approved): GET /admin/vouchers,
 * newest first, filters country and status, cursor paging; only codes of the admin's countries. status is the voucher's state NOW: ended when ended by an
 * admin or past its end, else as stored (running | paused).
 */

export type VoucherStatus = "running" | "paused" | "ended";

export type VoucherView = {
  voucherId: string; code: string; status: VoucherStatus; country: string; currency: string; timeZone: string;
  amountMinor: number; maxUsesTotal: number; budgetMinor: number; uses: number; paid: { amountMinor: number; currency: string };
  startsLocal: string; endsLocal: string; startsAt: string; endsAt: string; version: number; createdBy: string; createdAt: string;
};

const stateOf = (v: VoucherRow, now: Date): VoucherStatus => (v.status === "ended" || now.getTime() >= v.ends_at.getTime() ? "ended" : v.status);

export const voucherView = (v: VoucherRow, now: Date): VoucherView => ({
  voucherId: v.voucher_id, code: v.code, status: stateOf(v, now), country: v.country, currency: v.currency, timeZone: v.time_zone,
  amountMinor: Number(v.amount_minor), maxUsesTotal: v.max_uses_total, budgetMinor: Number(v.budget_minor), uses: v.uses,
  paid: { amountMinor: Number(v.paid_minor), currency: v.currency }, startsLocal: v.starts_local, endsLocal: v.ends_local,
  startsAt: v.starts_at.toISOString(), endsAt: v.ends_at.toISOString(), version: v.version, createdBy: v.created_by, createdAt: v.created_at.toISOString(),
});

const cursorOf = (at: Date, id: string) => Buffer.from(`${at.toISOString()}|${id}`).toString("base64url");
function readCursor(cursor: string): [Date, string] {
  const [a, b] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  const at = new Date(a ?? "");
  if (!a || !b || Number.isNaN(at.getTime())) throw badRequest("The cursor is not valid.", "invalid_cursor");
  return [at, b];
}

export async function listVouchers(
  ex: Executor,
  q: { country?: string | undefined; status?: VoucherStatus | undefined; cursor?: string | undefined; limit?: number | undefined },
  now: Date,
  who: { zones?: readonly string[] } = { zones: ["*"] },
): Promise<{ items: VoucherView[]; nextCursor: string | null }> {
  const limit = q.limit ?? 50;
  const after = q.cursor ? readCursor(q.cursor) : null;
  const state = q.status === undefined ? sql`TRUE`
    : q.status === "ended" ? sql`(status = 'ended' OR ends_at <= ${now})`
      : sql`(status = ${q.status} AND ends_at > ${now})`;
  const rows = await sql<VoucherRow>`
    SELECT * FROM vouchers
    WHERE ${q.country ? sql`country = ${q.country}` : sql`TRUE`} AND ${state} AND ${inCountriesOf(who, sql`vouchers.country`)}
      AND ${after ? sql`(created_at, voucher_id) < (${after[0]}, ${after[1]})` : sql`TRUE`}
    ORDER BY created_at DESC, voucher_id DESC LIMIT ${limit + 1}`.execute(ex);
  const page = rows.rows.slice(0, limit);
  const last = page[page.length - 1];
  return { items: page.map((v) => voucherView(v, now)), nextCursor: rows.rows.length > limit && last ? cursorOf(last.created_at, last.voucher_id) : null };
}
