import { sql } from "kysely";
import { z } from "zod";
import { audit } from "../admin/audit.js";
import { driverInScope } from "../admin/driversOwing.js";
import type { Principal } from "../auth/guard.js";
import type { Executor, Trx } from "../db/db.js";
import { assertReason, documentForAdmin } from "../documents/service.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { parseBody } from "../http/validate.js";
import { noticeLanguage, TEXT_LANGUAGE, type Lang } from "../notifications/noticeLanguage.js";
import { noticeTexts } from "../notifications/noticeTexts.js";
import { notify } from "../notifications/service.js";
import { companyMemberSql, payeeOfPayoutSql } from "../payments/companyStop.js";
import { bankStorageUnavailable, currentBank, openBank } from "./bankDetailsStore.js";
import { BANK_STATEMENT, bankFactsSql, bankReviewOf, bankReviewsOf, lockBankOf, type AdminBankReview, type BankState, type StatementState } from "./bankReviewState.js";

/**
 * contract.json#driverBankDetails.review (v0.18.332): the bank statement and the typed details, seen together and approved or
 * rejected in one decision, and the list of banks to check. Step 1 (the statement alone) is documents/service.ts.
 */

type Statement = { documentId: string; mainId: string; version: number; uploadedAt: Date };
/** The newest statement file: a waiting (or rejected) renewal, else the document. */
async function newestStatement(ex: Executor, driverId: string): Promise<Statement | null> {
  const row = await ex
    .selectFrom("documents as d")
    .leftJoin("document_renewals as r", "r.document_id", "d.document_id")
    .select(["d.document_id", "d.version", "d.uploaded_at", "r.renewal_id", "r.version as renewal_version", "r.uploaded_at as renewal_at"])
    .where("d.owner_kind", "=", "driver").where("d.owner_id", "=", driverId).where("d.type", "=", BANK_STATEMENT)
    .executeTakeFirst();
  const uploadedAt = row?.renewal_at ?? row?.uploaded_at;
  if (!row || !uploadedAt) return null;
  return { documentId: row.renewal_id ?? row.document_id, mainId: row.document_id, version: row.renewal_version ?? row.version, uploadedAt };
}

/* ---- the window: both side by side */

/** GET /admin/drivers/{driverId}/bank-details/review (BankReviewWindow): the full details, one audit row, never a number in it. */
export async function bankReviewWindow(trx: Trx, who: Principal, driverId: string, now: Date) {
  await driverInScope(trx, who, driverId);
  const { state, statement } = await bankReviewOf(trx, driverId);
  const [file, row] = [statement === "none" ? null : await newestStatement(trx, driverId), await currentBank(trx, driverId)];
  const secret = row ? openBank(row) : null;
  if (row && secret === null) throw bankStorageUnavailable();
  const last = await currentDecision(trx, driverId);
  await audit(trx, { adminId: who.subjectId, action: "bank_details.view", targetType: "driver", targetId: driverId, zoneId: await zoneOf(trx, driverId), detail: { ...(row ? { bankId: row.bank_id } : {}), ...(file ? { documentId: file.documentId } : {}) }, at: now });
  return {
    state,
    statement: file ? { documentId: file.documentId, status: statement, version: file.version, uploadedAt: file.uploadedAt.toISOString() } : null,
    bank: row && secret ? { bankId: row.bank_id, ...secret, ...(row.bank_name ? { bankName: row.bank_name } : {}), changedAt: row.changed_at.toISOString() } : null,
    ...(last ? { decision: { decision: last.decision, at: last.decided_at.toISOString(), ...(last.name ? { by: last.name } : {}), ...(last.note ? { note: last.note } : {}) } } : {}),
  };
}
const currentDecision = (ex: Executor, driverId: string) =>
  ex.selectFrom("driver_bank_reviews as r").leftJoin("admins as a", "a.admin_id", "r.decided_by").select(["r.decision", "r.decided_at", "r.note", "a.name"]).where("r.driver_id", "=", driverId).where("r.ended_at", "is", null).executeTakeFirst();
const zoneOf = async (ex: Executor, driverId: string) => (await ex.selectFrom("drivers").select("zone_ids").where("driver_id", "=", driverId).executeTakeFirst())?.zone_ids[0] ?? null;

/* ---- the decision on both */

const BankBody = z.object({ decision: z.enum(["approved", "rejected"]), note: z.string().max(1000).optional(), documentId: z.string().max(64).optional(), documentVersion: z.number().int().optional(), bankId: z.string().max(64).optional() });

/**
 * POST /admin/drivers/{driverId}/bank/review (documents.approve): approves or rejects exactly the bank and the statement the
 * staff member saw, once, only from in_review with a clear statement, under the driver's row lock.
 */
export async function adminReviewBank(trx: Trx, who: Principal, driverId: string, rawBody: unknown, now: Date) {
  await driverInScope(trx, who, driverId);
  const body = parseBody(BankBody, rawBody);
  assertReason(body.decision, body.note);
  await lockBankOf(trx, driverId);
  const { state, statement } = await bankReviewOf(trx, driverId);
  const refuse = (message: string, reason: string) => new ApiError("conflict", message, { reason, details: [`state:${state}`, `statement:${statement}`] });
  const file = statement === "none" ? null : await newestStatement(trx, driverId);
  if (file === null) throw notFound("No bank details are uploaded yet.", "bank_not_uploaded");
  const bank = await currentBank(trx, driverId);
  if (!bank) throw refuse("The driver has not typed the bank details yet.", "bank_details_missing");
  if (body.documentId !== file.documentId || body.documentVersion !== file.version || body.bankId !== bank.bank_id) throw refuse("The bank or the statement changed since you opened it. Look at it again.", "bank_changed");
  if (await currentDecision(trx, driverId)) throw refuse("This bank is already approved or rejected.", "bank_already_decided");
  if (statement !== "clear") throw refuse("Mark the bank statement as clear first.", "bank_statement_not_clear");
  const note = body.note?.trim() || null;
  await trx.insertInto("driver_bank_reviews").values({ driver_id: driverId, bank_id: bank.bank_id, document_id: file.mainId, file_at: file.uploadedAt, decision: body.decision, note, decided_by: who.subjectId, decided_at: now }).execute();
  await audit(trx, { adminId: who.subjectId, action: body.decision === "approved" ? "bank_details.approve" : "bank_details.reject", targetType: "driver", targetId: driverId, zoneId: await zoneOf(trx, driverId), detail: { bankId: bank.bank_id, documentId: file.documentId, last4: bank.last4, ...(note ? { note } : {}) }, at: now });
  await noticeBankDecision(trx, driverId, body.decision, now);
  return documentForAdmin(trx, file.mainId);
}

/** review.noticeTexts (the owner, 26 December 2026): the page's name and the state word the app shows, nothing else. */
const MY_BANK: Record<Lang, string> = { sv: "Min bank", fr: "Ma banque", en: "My bank" };
const STATE_WORD: Record<"bank_approved" | "bank_refused", Record<Lang, string>> = {
  bank_approved: { sv: "Godkänt", fr: "Approuvé", en: "Approved" },
  bank_refused: { sv: "Avslaget", fr: "Refusé", en: "Rejected" },
};
async function noticeBankDecision(trx: Trx, driverId: string, decision: "approved" | "rejected", now: Date): Promise<void> {
  const driver = await trx.selectFrom("drivers").select(TEXT_LANGUAGE).where("driver_id", "=", driverId).executeTakeFirstOrThrow();
  const kind = decision === "approved" ? "bank_approved" : "bank_refused";
  const { texts, ...text } = noticeTexts(await noticeLanguage(trx, { actor: "driver", id: driverId, language: driver.language }), (l) => ({ title: MY_BANK[l], body: STATE_WORD[kind][l] }));
  await notify(trx, { audience: "driver", subjectId: driverId, kind, ...text, deepLink: "movera-driver://bank", data: { state: decision === "approved" ? "approved" : "refused", texts } }, now);
}

/** Payout.bankReview (staff): the bank of the one each payout pays; none when a company has no owner. */
export async function payeeBanks(ex: Executor, payoutIds: string[]): Promise<Map<string, AdminBankReview>> {
  if (payoutIds.length === 0) return new Map();
  const { rows } = await sql<{ payout_id: string; payee: string | null }>`SELECT p.payout_id, ${payeeOfPayoutSql(sql.ref("p.payout_id"))} AS payee FROM payouts p WHERE p.payout_id = ANY(${payoutIds}::text[])`.execute(ex);
  const reviews = await bankReviewsOf(ex, rows.flatMap((r) => (r.payee ? [r.payee] : [])));
  const out = new Map<string, AdminBankReview>();
  for (const r of rows) {
    const review = r.payee ? reviews.get(r.payee) : undefined;
    if (review) out.set(r.payout_id, review);
  }
  return out;
}

/* ---- the list: banks to check */

export const BANK_FILTERS = ["waiting", "approved", "not_approved", "rejected", "all"] as const;
export type BankFilter = (typeof BANK_FILTERS)[number];
const FILTER_SQL: Record<BankFilter, ReturnType<typeof sql<boolean>>> = {
  waiting: sql<boolean>`b.state = 'in_review'`,
  approved: sql<boolean>`b.state = 'approved'`,
  not_approved: sql<boolean>`b.state <> 'approved'`,
  rejected: sql<boolean>`b.state = 'refused'`,
  all: sql<boolean>`true`,
};
type BankRow = AdminBankReview & { driver_id: string; first_name: string; last_name: string; country: string | null; state: BankState; statement: StatementState; last4: string | null; waiting_since: Date | null };

/**
 * GET /admin/bank-reviews (BankReviewPage): every driver who is paid himself, in the admin's zones: a company's owner, or one
 * outside every company with a typed bank, a statement sent or a payout above 0 that waits. The longest waiting first, then by id.
 */
export async function listBankReviews(ex: Executor, zones: string[] | null, input: { filter: BankFilter; cursor?: string; limit: number }) {
  const after = input.cursor === undefined ? null : readListCursor(input.cursor);
  const banks = sql`
    SELECT d.driver_id, d.first_name, d.last_name, d.country, f.state, f.statement, f.last4, f.waiting_since
      FROM drivers d CROSS JOIN LATERAL ${bankFactsSql(sql.ref("d.driver_id"))} f
     WHERE d.erased_at IS NULL AND NOT ${companyMemberSql(sql.ref("d.driver_id"))}
       AND (${zones === null}::boolean OR d.zone_ids && ${zones ?? []}::text[])
       AND (EXISTS (SELECT 1 FROM fleets o WHERE o.owner_driver_id = d.driver_id) OR f.state <> 'none' OR f.statement <> 'none'
            OR EXISTS (SELECT 1 FROM payouts p WHERE p.driver_id = d.driver_id AND p.status IN ('pending', 'pending_approval') AND p.amount_minor > 0))`;
  // Those who do not wait come after all who do; "z" is after every time.
  const key = sql<string>`coalesce(to_char(b.waiting_since AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'), 'z')`;
  const { rows } = await sql<BankRow & { sort: string }>`
    SELECT b.*, ${key} AS sort FROM (${banks}) b WHERE ${FILTER_SQL[input.filter]} ${after ? sql`AND (${key} COLLATE "C", b.driver_id COLLATE "C") > (${after.sort}, ${after.id})` : sql``}
     ORDER BY ${key} COLLATE "C", b.driver_id COLLATE "C" LIMIT ${input.limit + 1}`.execute(ex);
  const counted = (await sql<Record<"waiting" | "approved" | "rejected" | "all", number>>`
    SELECT count(*) FILTER (WHERE ${FILTER_SQL.waiting})::int AS waiting, count(*) FILTER (WHERE ${FILTER_SQL.approved})::int AS approved,
           count(*) FILTER (WHERE ${FILTER_SQL.rejected})::int AS rejected, count(*)::int AS all FROM (${banks}) b`.execute(ex)).rows[0]!;
  const page = rows.slice(0, input.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => ({
      driverId: r.driver_id,
      name: [r.first_name, r.last_name].filter(Boolean).join(" "),
      ...(r.country ? { country: r.country } : {}),
      state: r.state,
      statement: r.statement,
      ...(r.waiting_since ? { waitingSince: r.waiting_since.toISOString() } : {}),
      ...(r.last4 ? { last4: r.last4 } : {}),
    })),
    counts: { waiting: counted.waiting, approved: counted.approved, notApproved: counted.all - counted.approved, rejected: counted.rejected, all: counted.all },
    nextCursor: rows.length > input.limit && last ? Buffer.from(`${last.sort}|${last.driver_id}`).toString("base64url") : null,
  };
}
function readListCursor(cursor: string): { sort: string; id: string } {
  const [sort, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  if (!sort || !id || !/^(z|\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6})$/.test(sort)) throw badRequest("The cursor is not valid.", "invalid_cursor");
  return { sort, id };
}
