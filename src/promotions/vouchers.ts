import { sql } from "kysely";
import type { Executor, Trx } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { auditPromotion, promoId } from "./audit.js";
import { requireMay } from "./roles.js";
import { windowOf } from "./time.js";
import { creditWallet } from "../riders/wallet.js";
import { contract } from "../contract/contract.js";
import { COUNTRY_WALLET_CURRENCY, riderPlace } from "../riders/place.js";
import { fileApproval, registerApprovalHandler, type PendingApproval } from "../admin/approvals.js";

/**
 * v0.18.213 draft (contract.json#promotions.vouchers; owner change 2026-12-09 via the supervisor): a voucher is redeemed
 * on the Wallet screen and its amount is CREDITED to the rider's wallet (a Movera-funded credit). It is never a ride
 * discount and never competes with a promotion. POST /rider/vouchers/redeem { code }:
 * - idempotent per rider + code: the same rider redeeming again gets the same answer (alreadyRedeemed true), no 2nd credit;
 * - at most maxUsesTotal riders and at most budgetMinor in total (409 voucher_used);
 * - only between its start and end in zone local time, and while running (409 voucher_expired after the end);
 * - an unknown, paused, not yet started or malformed code is 400 voucher_invalid (one answer: no hint which part failed).
 * The voucher row is locked for the whole redeem, so two riders never both take the last use or budget.
 * The wallet gets one wallet_entries row (kind adjustment, +amount) and rider_wallets moves by +amount.
 */

export type VoucherInput = {
  code: string;
  country: string;
  currency: string;
  timeZone: string;
  amountMinor?: number | null;
  maxUsesTotal?: number | null;
  budgetMinor?: number | null;
  startsLocal: string;
  endsLocal: string;
};

export type VoucherRow = {
  voucher_id: string; code: string; country: string; currency: string; amount_minor: string; max_uses_total: number; budget_minor: string;
  time_zone: string; starts_local: string; ends_local: string; starts_at: Date; ends_at: Date; status: "running" | "paused" | "ended";
  uses: number; paid_minor: string; version: number; created_by: string; created_at: Date;
};

export const normaliseCode = (code: string): string => code.trim().toUpperCase();
const CODE = /^[A-Z0-9-]{4,24}$/;
const positive = (v: number | null | undefined): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

/** The save rules; the first problem answers with its own reason. */
export function voucherProblem(input: VoucherInput): string | null {
  if (!CODE.test(normaliseCode(input.code))) return "voucher_code_invalid";
  if (!positive(input.amountMinor) || !positive(input.maxUsesTotal) || !positive(input.budgetMinor)) return "fraud_limits_required";
  if (input.budgetMinor < input.amountMinor) return "limits_invalid";
  return null;
}

type Who = { subjectId: string; role?: string; perms?: readonly string[]; zones?: readonly string[] };
type Money = { amountMinor: number; currency: string };

/**
 * Owner 2026-12-29 (fault 3 "Finance admin, max 500 kr"; contract.json#promotions.vouchers.moneyRules): the most one
 * rider can get from a voucher, and the budget above which a second finance admin must approve it, per currency.
 */
export const VOUCHER_RULES = (contract as unknown as { promotions: { vouchers: { moneyRules: { maxPerRider: Record<string, Money>; secondAdminAbove: Record<string, Money>; approvalAction: string } } } }).promotions.vouchers.moneyRules;
export const VOUCHER_APPROVAL_ACTION = VOUCHER_RULES.approvalAction;

/** The admin may act in this country: all zones, or at least one of their zones is in it. */
async function coversCountry(ex: Executor, who: Who, country: string): Promise<boolean> {
  const zones = who.zones ?? [];
  if (zones.includes("*")) return true;
  if (zones.length === 0) return false;
  const hit = await ex.selectFrom("zones").select("zone_id").where("zone_id", "in", [...zones]).where("country", "=", country).executeTakeFirst();
  return hit !== undefined;
}

/**
 * Every rule a new voucher must pass before it is made or filed for a second admin (fault 3): the finance right, the
 * admin's own country, the country's wallet currency, the save rules, at most maxPerRider per rider.
 */
export async function checkVoucher(ex: Executor, who: Who, input: VoucherInput): Promise<void> {
  requireMay(who, "voucher");
  if (!(await coversCountry(ex, who, input.country))) throw new ApiError("forbidden", "This country is outside your scope.", { reason: "zone_out_of_scope" });
  const currency = COUNTRY_WALLET_CURRENCY[input.country];
  if (!currency || input.currency !== currency) throw badRequest(`Vouchers in this country are in ${currency ?? "its own currency"}.`, "wallet_currency_mismatch");
  const problem = voucherProblem(input);
  if (problem !== null) throw badRequest(`The voucher cannot be saved: ${problem}.`, problem);
  const max = VOUCHER_RULES.maxPerRider[currency];
  if (!max || (input.amountMinor ?? 0) > max.amountMinor) throw new ApiError("invalid_request", "That is more than one voucher may give.", { reason: "voucher_too_large", details: [`max ${max?.amountMinor ?? 0} ${currency}`] });
}

/** The most a code can pay in all (promotions.vouchers.secondApproval): min(amountMinor × maxUsesTotal, budgetMinor). */
export const mostItPays = (input: VoucherInput): number => Math.min((input.amountMinor ?? 0) * (input.maxUsesTotal ?? 0), input.budgetMinor ?? 0);

/** A code that can pay more than secondAdminAbove in all waits for a second finance admin. */
export function voucherNeedsSecondAdmin(input: VoucherInput): boolean {
  const above = VOUCHER_RULES.secondAdminAbove[input.currency];
  return !above || mostItPays(input) > above.amountMinor;
}

/**
 * POST /admin/vouchers after its checks: made at once (VoucherRow), or filed for a second finance admin
 * (PendingApproval; approval action money.voucher_create, approve permission finance.edit). The voucher id is chosen
 * now, so the approval names the voucher it makes.
 */
export async function createOrFileVoucher(trx: Trx, who: Who & { subjectId: string }, input: VoucherInput, aware: boolean, now: Date): Promise<{ made: VoucherRow } | { filed: PendingApproval }> {
  await checkVoucher(trx, who, input);
  if (!voucherNeedsSecondAdmin(input)) return { made: await createVoucher(trx, who, input, now) };
  // adminApproval: an older panel would show a held code as made; it is told to reload instead (nothing filed).
  if (!aware) throw new ApiError("conflict", "This voucher needs a second admin. Reload the admin panel to send it for approval.", { reason: "admin_update_required" });
  const code = normaliseCode(input.code);
  if ((await sql`SELECT 1 FROM vouchers WHERE code = ${code}`.execute(trx)).rows.length > 0) throw new ApiError("conflict", "This code is already used by another voucher.", { reason: "voucher_code_taken" });
  const most = mostItPays(input);
  // targetId = the code as typed, upper case (promotions.vouchers.secondApproval); Approval.amount = the most it can pay.
  const filed = await fileApproval(trx, who as never, {
    action: VOUCHER_APPROVAL_ACTION, targetType: "config", targetId: code, zoneId: null, approvePermission: "finance.edit",
    payload: { ...input, code, _requester: { zones: who.zones ?? [], ...(who.role ? { role: who.role } : {}), ...(who.perms ? { perms: who.perms } : {}) } },
    money: { amountMinor: most, currency: input.currency, totalMinor: most, aware: true, secondFactor: undefined },
  }, now);
  return { filed };
}

registerApprovalHandler(VOUCHER_APPROVAL_ACTION, async (trx, payload, approvedBy, requestedBy, now) => {
  const { _requester, ...input } = payload as VoucherInput & { _requester?: { zones?: string[]; role?: string; perms?: string[] } };
  // The approver's scope must cover the code's country (promotions.vouchers.secondApproval).
  if (approvedBy !== null) {
    const approver = await trx.selectFrom("admins").select(["zone_ids", "countries"]).where("admin_id", "=", approvedBy).executeTakeFirst();
    const zones = approver?.zone_ids ?? null;
    const countries = approver?.countries ?? null;
    const all = zones === null && countries === null;
    if (!all && !(countries ?? []).includes(input.country) && !(await coversCountry(trx, { subjectId: approvedBy, zones: zones ?? [] }, input.country))) {
      throw new ApiError("forbidden", "This country is outside your scope.", { reason: "zone_out_of_scope" });
    }
  }
  // The requester's own rights and scope, read again from the request (never wider than when they asked).
  const who: Who = { subjectId: requestedBy, zones: _requester?.zones ?? [], ...(_requester?.role ? { role: _requester.role } : {}), ...(_requester?.perms ? { perms: _requester.perms } : {}) };
  await checkVoucher(trx, who, input);
  return createVoucher(trx, who, input, now);
});

export async function createVoucher(trx: Trx, who: Who, input: VoucherInput, now: Date, chosenId?: string): Promise<VoucherRow> {
  requireMay(who, "voucher");
  const problem = voucherProblem(input);
  if (problem !== null) throw badRequest(`The voucher cannot be saved: ${problem}.`, problem);
  const code = normaliseCode(input.code);
  const { startsAt, endsAt } = await windowOf(trx, input.startsLocal, input.endsLocal, input.timeZone);
  const voucherId = chosenId ?? promoId("vch");
  const inserted = await sql<VoucherRow>`
    INSERT INTO vouchers (voucher_id, code, country, currency, amount_minor, max_uses_total, budget_minor, time_zone, starts_local, ends_local,
      starts_at, ends_at, created_by, created_at, updated_at)
    VALUES (${voucherId}, ${code}, ${input.country}, ${input.currency}, ${input.amountMinor}, ${input.maxUsesTotal}, ${input.budgetMinor}, ${input.timeZone},
      ${input.startsLocal}, ${input.endsLocal}, ${startsAt}, ${endsAt}, ${who.subjectId}, ${now}, ${now})
    ON CONFLICT (code) DO NOTHING
    RETURNING *`.execute(trx);
  const row = inserted.rows[0];
  if (row === undefined) throw new ApiError("conflict", "This code is already used by another voucher.", { reason: "voucher_code_taken" });
  await auditPromotion(trx, who.subjectId, "voucher.create", "voucher", voucherId, { code, amountMinor: input.amountMinor, maxUsesTotal: input.maxUsesTotal, budgetMinor: input.budgetMinor });
  return row;
}

export type Redeemed = {
  voucherId: string;
  code: string;
  credited: { amountMinor: number; currency: string };
  balance: { amountMinor: number; currency: string };
  redeemedAt: string;
  alreadyRedeemed: boolean;
};

const invalid = () => badRequest("This code is not valid.", "voucher_invalid");

async function balanceOf(ex: Executor, riderId: string, currency: string): Promise<number> {
  const r = await sql<{ b: string }>`SELECT balance_minor AS b FROM rider_wallets WHERE rider_id = ${riderId} AND currency = ${currency}`.execute(ex);
  return Number(r.rows[0]?.b ?? 0);
}

/** POST /rider/vouchers/redeem: credit the rider's wallet once per rider + code. */
export async function redeemVoucher(trx: Trx, riderId: string, rawCode: string, now: Date): Promise<Redeemed> {
  const code = normaliseCode(rawCode);
  if (!CODE.test(code)) throw invalid();
  const r = await sql<VoucherRow>`SELECT * FROM vouchers WHERE code = ${code} FOR UPDATE`.execute(trx);
  const v = r.rows[0];
  if (v === undefined) throw invalid();
  const answer = async (amountMinor: number, at: Date, alreadyRedeemed: boolean): Promise<Redeemed> => ({
    voucherId: v.voucher_id, code, credited: { amountMinor, currency: v.currency }, balance: { amountMinor: await balanceOf(trx, riderId, v.currency), currency: v.currency },
    redeemedAt: at.toISOString(), alreadyRedeemed,
  });
  const before = await sql<{ amount_minor: string; created_at: Date }>`SELECT amount_minor, created_at FROM voucher_redemptions WHERE voucher_id = ${v.voucher_id} AND rider_id = ${riderId}`.execute(trx);
  if (before.rows[0] !== undefined) return answer(Number(before.rows[0].amount_minor), before.rows[0].created_at, true);
  if (v.status === "ended" || now.getTime() >= v.ends_at.getTime()) throw new ApiError("conflict", "This code has expired.", { reason: "voucher_expired" });
  if (v.status !== "running" || now.getTime() < v.starts_at.getTime()) throw invalid();
  // Owner 2026-12-29 (fault 3, promotions.vouchers.moneyRules.riderCountry): only a rider of the voucher's country (his
  // last trip's zone, else the zone he was last seen in). Unknown or another country: the same one answer.
  if ((await riderPlace(trx, riderId))?.country !== v.country) throw invalid();
  const amount = Number(v.amount_minor);
  if (v.uses >= v.max_uses_total || Number(v.paid_minor) + amount > Number(v.budget_minor)) throw new ApiError("conflict", "This code has been used up.", { reason: "voucher_used" });
  // The one way money comes into a wallet: it also marks the fees it covers as paid and pays an open card debt (W3).
  const entryId = await creditWallet(trx, riderId, { amountMinor: amount, currency: v.currency }, null, now, "adjustment");
  await sql`
    INSERT INTO voucher_redemptions (redemption_id, voucher_id, rider_id, entry_id, currency, amount_minor, created_at)
    VALUES (${promoId("vrd")}, ${v.voucher_id}, ${riderId}, ${entryId}, ${v.currency}, ${amount}, ${now})`.execute(trx);
  await sql`UPDATE vouchers SET uses = uses + 1, paid_minor = paid_minor + ${amount}, updated_at = ${now} WHERE voucher_id = ${v.voucher_id}`.execute(trx);
  await auditPromotion(trx, null, "voucher.redeem", "voucher", v.voucher_id, { riderId, entryId, amountMinor: amount, currency: v.currency });
  return answer(amount, now, false);
}

/**
 * contract.json#promotions.vouchers.stop (v0.18.261; owner 2026-12-29 fault 3: a finance admin): POST
 * /admin/vouchers/{voucherId}/pause | resume | end. The code's country in the admin's scope (403 zone_out_of_scope); a
 * version that is not the current one: 409 version_mismatch; any step on an ended code: 409 voucher_ended; the same
 * state again answers with no change. End needs a reason (3-300 characters) and is for good.
 */
export async function voucherStep(trx: Trx, who: Who & { subjectId: string }, voucherId: string, step: "pause" | "resume" | "end", body: { expectedVersion: number; reason?: string }, now: Date): Promise<VoucherRow> {
  requireMay(who, "voucher");
  const v = (await sql<VoucherRow>`SELECT * FROM vouchers WHERE voucher_id = ${voucherId} FOR UPDATE`.execute(trx)).rows[0];
  if (v === undefined) throw new ApiError("not_found", "No such voucher.", { reason: "voucher_not_found" });
  if (!(await coversCountry(trx, who, v.country))) throw new ApiError("forbidden", "This country is outside your scope.", { reason: "zone_out_of_scope" });
  if (v.status === "ended") throw new ApiError("conflict", "This voucher has ended.", { reason: "voucher_ended" });
  if (v.version !== body.expectedVersion) throw new ApiError("version_mismatch", "The voucher changed since you last saw it.", {});
  const to = step === "pause" ? "paused" : step === "resume" ? "running" : "ended";
  if (v.status === to) return v;
  const row = (await sql<VoucherRow>`UPDATE vouchers SET status = ${to}, version = version + 1, updated_at = ${now} WHERE voucher_id = ${voucherId} RETURNING *`.execute(trx)).rows[0]!;
  await auditPromotion(trx, who.subjectId, `voucher.${step}`, "voucher", voucherId, { from: v.status, to, ...(body.reason ? { reason: body.reason } : {}) });
  return row;
}
