import { countryHome } from "../drivers/payRequest.js";
import { sql, type ColumnType } from "kysely";
import "../payments/cardSchema.js";
import type { Principal } from "../auth/guard.js";
import { adminCoversZone } from "../auth/guard.js";
import { contract } from "../contract/contract.js";
import type { Executor, Trx } from "../db/db.js";
import { PAID_AFTER_PAYOUT } from "../drivers/owes.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { pickNoticeLanguage, type Lang } from "../notifications/noticeLanguage.js";
import { newId } from "../ids.js";
import { audit } from "./audit.js";

/**
 * DRIVER-WALLET-PAYOUT-DETAILS (owner 2026-12-14; contract v0.18.225, contract.json#driverPayoutDetails): what each
 * payout is made of (Payout.breakdown), its "Other" items (Payout.adjustments) and the admin's "Add or take money"
 * (POST /admin/drivers/{driverId}/payout-adjustments). Everything is read from the payout's OWN earnings entries
 * (earnings_entries.payout_id), so a number never moves to another payout.
 *
 * "Other" items, each counted once (driverPayoutDetails.disputes):
 * - an admin adjustment (payout_adjustments): its earnings entry (kind adjustment, no trip) is in the payout that pays it;
 * - a lost card dispute (card_dispute_adjustments, migration 0174): the payout line part is its earnings entry (entry_id),
 *   listed in the payout that holds that entry; the held part is listed in the payout whose card transfer held it
 *   (held_payout_id), with held_kept_minor — never summed again from card_transfer_items.forfeited_minor.
 * The entries of these items are left out of `rides`, so the same money is never both a ride and "Other".
 */

type Money = { amountMinor: number; currency: string };
export type AdjustmentType = "dispute" | "bonus" | "correction";
export const ADJUSTMENT_TYPES: readonly AdjustmentType[] = ["dispute", "bonus", "correction"];
export type PayoutAdjustmentView = { adjustmentId: string; type: AdjustmentType; label: string; tripId?: string; tripDate?: string; amount: Money; createdAt: string; payoutId?: string | null };
export type PayoutDebtView = { amount: Money; state: "settled" | "carried" | "fromLastWeek" };
export type PayoutHeldView = { amount: Money; state: "held" | "sent" };
export type PayoutBreakdownView = { rides: Money; tips: Money; ridesAndTips: Money; other?: Money; cleaningFee?: Money; cashReceived: Money; debt?: PayoutDebtView; held?: PayoutHeldView; moveraGets: Money };
export type PayoutDetails = { breakdown: PayoutBreakdownView; adjustments: PayoutAdjustmentView[] };

/** The payout row fields the details need (admin/payouts.ts PayoutRow). */
export type PayoutDetailsRow = { payout_id: string; driver_id: string; currency: string; amount_minor: string | number; lines: unknown; status: string; period_start: Date };

/** A lost dispute's label: the server's text in the driver's language (own, else his country's, else en). */
export const DISPUTE_LABEL: Record<Lang, string> = { sv: "Kortbetalning bestriden", en: "Card payment disputed", fr: "Paiement par carte contesté" };
/** Largest amount an admin adjustment may carry either way (contract driverPayoutDetails.adminAdjust). */
export const ADJUSTMENT_MAX_MINOR = 100_000_000;
/** v0.18.226 P1 step 5 (contract.json#finish.refund.reasons.driverWeek): a rider refund taken back from the driver. */
export const REFUND_TAKEN_LABEL: Record<Lang, string> = { sv: "Återbetalning till resenären (din del)", en: "Rider refund (your part)", fr: "Remboursement au passager (votre part)" };
const REASON_MIN = 3;
const REASON_MAX = 300;
const CURRENCIES = Object.keys((contract as unknown as { currencies: Record<string, unknown> }).currencies);

interface PayoutAdjustmentsTable {
  adjustment_id: string;
  driver_id: string;
  type: AdjustmentType;
  reason: string;
  trip_id: string | null;
  currency: string;
  amount_minor: ColumnType<string, number | string, number | string>;
  entry_id: string;
  created_by: string | null;
  created_at: ColumnType<Date, Date, Date>;
}
declare module "../db/schema.js" {
  interface Database {
    payout_adjustments: PayoutAdjustmentsTable;
  }
}

const iso = (at: Date | string) => new Date(at).toISOString();
const lineOf = (lines: unknown, code: string): number =>
  Array.isArray(lines) ? (lines as { code?: string; amountMinor?: number }[]).filter((l) => l?.code === code).reduce((sum, l) => sum + Number(l.amountMinor ?? 0), 0) : 0;

type Item = PayoutAdjustmentView & { payoutId: string; entryId?: string };

/** The "Other" items of each payout, oldest first (one read per source for the whole page). */
async function itemsOf(ex: Executor, rows: readonly PayoutDetailsRow[], viewer: "admin" | "driver"): Promise<Map<string, Item[]>> {
  const ids = rows.map((r) => r.payout_id);
  const currency = new Map(rows.map((r) => [r.payout_id, r.currency]));
  const out = new Map<string, Item[]>(ids.map((id) => [id, []]));
  const admin = await ex
    .selectFrom("payout_adjustments as a")
    .innerJoin("earnings_entries as e", "e.entry_id", "a.entry_id")
    .select(["a.adjustment_id", "a.type", "a.reason", "a.trip_id", "a.amount_minor", "a.created_at", "a.entry_id", "e.payout_id"])
    .where("e.payout_id", "in", ids)
    .execute();
  const line = await ex
    .selectFrom("card_dispute_adjustments as d")
    .innerJoin("earnings_entries as e", "e.entry_id", "d.entry_id")
    .select(["d.dispute_id", "d.trip_id", "d.payout_line_minor", "d.created_at", "d.entry_id", "e.payout_id"])
    .where("e.payout_id", "in", ids)
    .where("d.payout_line_minor", ">", "0")
    .execute();
  const held = await ex
    .selectFrom("card_dispute_adjustments as d")
    .select(["d.dispute_id", "d.trip_id", "d.held_kept_minor", "d.created_at", "d.held_payout_id"])
    .where("d.held_payout_id", "in", ids)
    .where("d.held_kept_minor", ">", "0")
    .execute();
  // v0.18.226 P1 step 5 (finish.refund.reasons.driverWeek, Fable A'): a driver_fault refund's take-back is its own
  // "correction" line (not hidden in Rides); only refunds made from 0.18.226 on carry driver_entry_id, older ones stay in Rides.
  const taken = await ex
    .selectFrom("refunds as r")
    .innerJoin("earnings_entries as e", "e.entry_id", "r.driver_entry_id")
    .select(["r.refund_id", "r.trip_id", "r.driver_share_minor", "r.created_at", "r.driver_entry_id", "e.payout_id"])
    .where("e.payout_id", "in", ids)
    .where("r.driver_share_minor", ">", "0")
    .execute();
  const tripIds = [...new Set([...admin.map((a) => a.trip_id), ...line.map((d) => d.trip_id), ...held.map((d) => d.trip_id), ...taken.map((t) => t.trip_id)].filter((t): t is string => t !== null))];
  const tripDates = new Map<string, Date>();
  if (tripIds.length) {
    for (const t of await ex.selectFrom("trips").select(["trip_id", "ended_at", "created_at"]).where("trip_id", "in", tripIds).execute()) tripDates.set(t.trip_id, t.ended_at ?? t.created_at);
  }
  const langOf = new Map<string, Lang>();
  const disputed = [...new Set(rows.filter((r) => line.some((d) => d.payout_id === r.payout_id) || held.some((d) => d.held_payout_id === r.payout_id) || taken.some((t) => t.payout_id === r.payout_id)).map((r) => r.driver_id))];
  if (disputed.length) {
    for (const d of await ex.selectFrom("drivers").select(["driver_id", "language", "country"]).where("driver_id", "in", disputed).execute()) langOf.set(d.driver_id, pickNoticeLanguage(d.language, d.country));
  }
  const driverOf = new Map(rows.map((r) => [r.payout_id, r.driver_id]));
  const disputeLabel = (payoutId: string | null) => DISPUTE_LABEL[(payoutId && langOf.get(driverOf.get(payoutId)!)) || "en"];
  const trip = (tripId: string | null) => (tripId ? { tripId, ...(tripDates.has(tripId) ? { tripDate: iso(tripDates.get(tripId)!) } : {}) } : {});
  const push = (payoutId: string | null, item: Omit<Item, "payoutId" | "amount"> & { amountMinor: number }) => {
    if (!payoutId || !out.has(payoutId)) return;
    const { amountMinor, ...rest } = item;
    out.get(payoutId)!.push({ ...rest, amount: { amountMinor, currency: currency.get(payoutId)! }, payoutId });
  };
  for (const a of admin) push(a.payout_id, { adjustmentId: a.adjustment_id, type: a.type, label: a.reason, ...trip(a.trip_id), amountMinor: Number(a.amount_minor), createdAt: iso(a.created_at), entryId: a.entry_id });
  for (const d of line) push(d.payout_id, { adjustmentId: `dsp_${d.dispute_id}`, type: "dispute", label: disputeLabel(d.payout_id), ...trip(d.trip_id), amountMinor: -Number(d.payout_line_minor), createdAt: iso(d.created_at), entryId: d.entry_id! });
  for (const d of held) push(d.held_payout_id, { adjustmentId: `dsp_${d.dispute_id}_held`, type: "dispute", label: disputeLabel(d.held_payout_id), ...trip(d.trip_id), amountMinor: -Number(d.held_kept_minor), createdAt: iso(d.created_at) });
  // The admin reads English; the driver his language (pickNoticeLanguage: own, else his country's, else en), as disputes.
  const takenLabel = (payoutId: string | null) => REFUND_TAKEN_LABEL[viewer === "admin" ? "en" : (payoutId && langOf.get(driverOf.get(payoutId)!)) || "en"];
  for (const t of taken) push(t.payout_id, { adjustmentId: `rft_${t.refund_id}`, type: "correction", label: takenLabel(t.payout_id), ...trip(t.trip_id), amountMinor: -Number(t.driver_share_minor), createdAt: iso(t.created_at), entryId: t.driver_entry_id! });
  for (const list of out.values()) list.sort((x, y) => x.createdAt.localeCompare(y.createdAt) || x.adjustmentId.localeCompare(y.adjustmentId));
  return out;
}

/** breakdown.debt (contract driverPayoutDetails.debt): carried, then fromLastWeek, then settled. */
async function debtsOf(ex: Executor, rows: readonly PayoutDetailsRow[], linked: Map<string, number>): Promise<Map<string, PayoutDebtView>> {
  const out = new Map<string, PayoutDebtView>();
  const paidIds = rows.filter((r) => r.status === "paid").map((r) => r.payout_id);
  const netted = new Map<string, number>();
  if (paidIds.length) {
    const ops = await ex.selectFrom("card_ops").select(["ref_id", "payload"]).where("op_key", "in", paidIds.map((id) => `card_payout:${id}`)).execute();
    for (const op of ops) netted.set(op.ref_id, Number((op.payload as { netted?: number } | null)?.netted ?? 0));
  }
  for (const r of rows) {
    const amount = Number(r.amount_minor);
    const money = (amountMinor: number) => ({ amountMinor, currency: r.currency });
    const open = r.status === "pending" || r.status === "pending_approval";
    const paidLater = linked.get(r.payout_id) ?? 0;
    if (open && amount < 0) {
      const rest = -(amount + paidLater);
      if (rest > 0) out.set(r.payout_id, { amount: money(-rest), state: "carried" });
      continue;
    }
    let fromLastWeek = r.status === "paid" ? (netted.get(r.payout_id) ?? 0) : 0;
    if (r.status === "pending" && amount > 0) fromLastWeek = Math.min(amount, await nettedNow(ex, r));
    if (fromLastWeek > 0) {
      out.set(r.payout_id, { amount: money(-fromLastWeek), state: "fromLastWeek" });
      continue;
    }
    const settled = lineOf(r.lines, "paid_to_movera") + (amount < 0 && r.status === "paid" ? paidLater : 0);
    if (settled > 0) out.set(r.payout_id, { amount: money(settled), state: "settled" });
  }
  return out;
}

/**
 * Fable round 4 (contract driverPayoutDetails.held): the part of a payout's card transfer held out (an open dispute,
 * money not yet settled: card_transfer_items held) and sent in a later transfer. While some of it is still held: state
 * held, amount = what is still held (less what a lost dispute kept). Once all of it is released: state sent, amount =
 * what was sent later. Absent when nothing was held (or all of it was kept by lost disputes).
 */
async function heldOf(ex: Executor, ids: readonly string[]): Promise<Map<string, PayoutHeldView>> {
  const out = new Map<string, PayoutHeldView>();
  const rows = await ex.selectFrom("card_transfer_items").select(["payout_id", "currency", "amount_minor", "forfeited_minor", "outcome"]).where("payout_id", "in", ids).where("held", "=", true).execute();
  const by = new Map<string, { currency: string; open: number; sent: number }>();
  for (const r of rows) {
    const b = by.get(r.payout_id) ?? { currency: r.currency, open: 0, sent: 0 };
    const rest = Number(r.amount_minor) - Number(r.forfeited_minor);
    if (r.outcome === null) b.open += rest;
    else if (r.outcome === "released") b.sent += rest;
    by.set(r.payout_id, b);
  }
  for (const [id, b] of by) {
    if (b.open > 0) out.set(id, { amount: { amountMinor: b.open, currency: b.currency }, state: "held" });
    else if (b.sent > 0) out.set(id, { amount: { amountMinor: b.sent, currency: b.currency }, state: "sent" });
  }
  return out;
}

/**
 * What the card transfer of an unpaid payout will net now (connect.ts claimTransfer: older open payouts below 0, only
 * for a driver with an active payout account and a payout not yet transferred). 0 otherwise.
 */
async function nettedNow(ex: Executor, r: PayoutDetailsRow): Promise<number> {
  const account = await ex.selectFrom("driver_payout_accounts").select("status").where("driver_id", "=", r.driver_id).executeTakeFirst();
  if (account?.status !== "active") return 0;
  if (await ex.selectFrom("card_transfers").select("payout_id").where("payout_id", "=", r.payout_id).executeTakeFirst()) return 0;
  const row = await ex
    .selectFrom("payouts as p")
    .select(sql<string>`coalesce(sum(p.amount_minor + ${PAID_AFTER_PAYOUT}), 0)`.as("sum"))
    .where("p.driver_id", "=", r.driver_id)
    .where("p.currency", "=", r.currency)
    .where("p.amount_minor", "<", "0")
    .where("p.status", "in", ["pending", "pending_approval"])
    .where("p.period_start", "<", r.period_start)
    .executeTakeFirst();
  return Math.max(0, -Number(row?.sum ?? 0));
}

/**
 * Payout.breakdown and Payout.adjustments of a page of payouts (contract driverPayoutDetails.breakdown). moveraGets is
 * the viewer's Payout.summary.moveraGets. The admin view keeps adjustments[].payoutId; the driver view leaves it out.
 */
export async function payoutDetails(ex: Executor, rows: readonly PayoutDetailsRow[], viewer: "admin" | "driver", moveraGets: (payoutId: string) => Money | undefined): Promise<Map<string, PayoutDetails>> {
  const out = new Map<string, PayoutDetails>();
  if (rows.length === 0) return out;
  const ids = rows.map((r) => r.payout_id);
  const entries = await ex.selectFrom("earnings_entries").select(["payout_id", "entry_id", "kind", "amount_minor", "cash_minor"]).where("payout_id", "in", ids).execute();
  const items = await itemsOf(ex, rows, viewer);
  const asItem = new Set([...items.values()].flat().map((i) => i.entryId).filter((id): id is string => Boolean(id)));
  const sums = new Map(ids.map((id) => [id, { rides: 0, tips: 0, cash: 0, paidToMovera: 0, cleaningFee: 0 }]));
  for (const e of entries) {
    const s = sums.get(e.payout_id!)!;
    const amount = Number(e.amount_minor);
    if (e.kind === "tip") s.tips += amount;
    else if (e.kind === "paid_to_movera") s.paidToMovera += amount;
    // v0.18.263 (contract.json#cleaningClaims.payoutViews): a paid cleaning fee is its own part, never under rides.
    else if ((e.kind as string) === "cleaning_fee") s.cleaningFee += amount;
    // v0.18.291 (contract.json#driverPayoutDetails.breakdown): what Movera paid of a cash fare is already inside the trip's
    // earnings and its cash (the full fare); it was never in his hand and is no ride pay: off the cash, not into rides. A
    // credit taken back (below 0, older servers) stays in rides: his cash of that week does not change.
    else if (e.kind === "movera_credit" && amount > 0) s.cash -= amount;
    else if (!asItem.has(e.entry_id)) s.rides += amount;
    if (e.kind === "trip" || e.kind === "tip") s.cash += Number(e.cash_minor ?? 0);
  }
  // J8b: "Driver paid Movera" money linked to a payout after it was made = its paid_to_movera entries less its own line.
  const linked = new Map(rows.map((r) => [r.payout_id, sums.get(r.payout_id)!.paidToMovera - lineOf(r.lines, "paid_to_movera")]));
  const debts = await debtsOf(ex, rows, linked);
  const helds = await heldOf(ex, ids);
  for (const r of rows) {
    const s = sums.get(r.payout_id)!;
    const money = (amountMinor: number) => ({ amountMinor, currency: r.currency });
    const list = items.get(r.payout_id)!;
    const debt = debts.get(r.payout_id);
    out.set(r.payout_id, {
      breakdown: {
        rides: money(s.rides),
        tips: money(s.tips),
        ridesAndTips: money(s.rides + s.tips),
        ...(list.length ? { other: money(list.reduce((sum, i) => sum + i.amount.amountMinor, 0)) } : {}),
        ...(s.cleaningFee !== 0 ? { cleaningFee: money(s.cleaningFee) } : {}),
        cashReceived: money(s.cash),
        ...(debt ? { debt } : {}),
        ...(helds.get(r.payout_id) ? { held: helds.get(r.payout_id)! } : {}),
        moveraGets: moveraGets(r.payout_id) ?? money(0),
      },
      adjustments: list.map((i) => ({ adjustmentId: i.adjustmentId, type: i.type, label: i.label, ...(i.tripId ? { tripId: i.tripId } : {}), ...(i.tripDate ? { tripDate: i.tripDate } : {}), amount: i.amount, createdAt: i.createdAt, ...(viewer === "admin" ? { payoutId: i.payoutId } : {}) })),
    });
  }
  return out;
}

/* ---------------------------------------------------------------- POST /admin/drivers/{driverId}/payout-adjustments */

export type PayoutAdjustmentBody = { type: AdjustmentType; amount: { amountMinor: number; currency: string }; reason: string; tripId?: string };

/**
 * "Add or take money" (contract driverPayoutDetails.adminAdjust; finance.edit, Idempotency-Key at the route): one earnings
 * entry kind adjustment with NO trip (so never a ride's pay change, payoutSummary BQ-M29) at `now`, which the payout of
 * the period that holds `now` takes (his next payout), plus the payout_adjustments row that names it, and one audit row.
 */
export async function createPayoutAdjustment(trx: Trx, who: Principal, driverId: string, body: PayoutAdjustmentBody, now: Date): Promise<PayoutAdjustmentView> {
  const reason = body.reason.trim();
  if (reason.length < REASON_MIN || reason.length > REASON_MAX) throw badRequest("Write a reason (3 to 300 characters).", "reason_required");
  const amountMinor = body.amount.amountMinor;
  if (!Number.isInteger(amountMinor) || amountMinor === 0 || Math.abs(amountMinor) > ADJUSTMENT_MAX_MINOR) throw badRequest("The amount must be a whole number of minor units, not 0.", "invalid_amount");
  const currency = body.amount.currency;
  if (!CURRENCIES.includes(currency)) throw badRequest("Unknown currency.", "unknown_currency");
  const driver = await trx.selectFrom("drivers").select(["driver_id", "zone_ids", "country"]).where("driver_id", "=", driverId).forUpdate().executeTakeFirst();
  if (!driver) throw notFound("No such driver.", "driver_not_found");
  const zone = driver.zone_ids[0] ?? null;
  if (zone && !adminCoversZone(who, zone)) throw new ApiError("forbidden", "This zone is outside your scope.", { reason: "zone_out_of_scope" });
  // Fable final review (SHOULD): the money is in the driver's own currency (his country's), never another one, which
  // would sit in a payout of a currency he is never paid in.
  // Fable re-review: a driver with no country yet takes his zone's country.
  const country = driver.country ?? (zone ? (await trx.selectFrom("zones").select("country").where("zone_id", "=", zone).executeTakeFirst())?.country ?? null : null);
  const home = country ? await countryHome(trx, country) : null;
  if (home && home.currency !== currency) throw badRequest(`The amount must be in ${home.currency}, the driver's currency.`, "currency_mismatch");
  let tripDate: Date | undefined;
  if (body.tripId !== undefined) {
    const trip = await trx.selectFrom("trips").select(["trip_id", "ended_at", "created_at"]).where("trip_id", "=", body.tripId).where("driver_id", "=", driverId).executeTakeFirst();
    if (!trip) throw badRequest("That trip is not one of this driver's trips.", "trip_not_found");
    tripDate = trip.ended_at ?? trip.created_at;
  }
  // Fable re-review (SHOULD, double entry): the same adjustment (type, amount, reason, trip) still waiting for his next
  // payout is refused (409 duplicate_adjustment): two admins, or one admin twice with a new Idempotency-Key.
  const twin = await trx
    .selectFrom("payout_adjustments as a")
    .innerJoin("earnings_entries as e", "e.entry_id", "a.entry_id")
    .select("a.adjustment_id")
    .where("a.driver_id", "=", driverId)
    .where("a.type", "=", body.type)
    .where("a.reason", "=", reason)
    .where("a.currency", "=", currency)
    .where("a.amount_minor", "=", String(amountMinor))
    .where((eb) => (body.tripId === undefined ? eb("a.trip_id", "is", null) : eb("a.trip_id", "=", body.tripId)))
    .where("e.payout_id", "is", null)
    .executeTakeFirst();
  if (twin) throw new ApiError("conflict", "This adjustment is already waiting for the driver's next payout.", { reason: "duplicate_adjustment", details: [`adjustmentId:${twin.adjustment_id}`] });
  const entryId = newId("ern", now.getTime());
  const adjustmentId = newId("adj", now.getTime());
  await trx.insertInto("earnings_entries").values({ entry_id: entryId, driver_id: driverId, trip_id: null, kind: "adjustment", currency, amount_minor: amountMinor, gross_minor: null, commission_minor: null, cash_minor: null, at: now }).execute();
  await trx.insertInto("payout_adjustments").values({ adjustment_id: adjustmentId, driver_id: driverId, type: body.type, reason, trip_id: body.tripId ?? null, currency, amount_minor: amountMinor, entry_id: entryId, created_by: who.subjectId, created_at: now }).execute();
  const amount = { amountMinor, currency };
  await audit(trx, { adminId: who.subjectId, action: "driver.payout_adjustment", targetType: "driver", targetId: driverId, zoneId: zone, detail: { adjustmentId, entryId, type: body.type, amount, reason, tripId: body.tripId ?? null }, at: now });
  return { adjustmentId, type: body.type, label: reason, ...(body.tripId !== undefined ? { tripId: body.tripId, tripDate: iso(tripDate!) } : {}), amount, createdAt: now.toISOString(), payoutId: null };
}

/**
 * Fable re-review (SHOULD): GET /admin/drivers/{driverId}/payout-adjustments (finance.read): the driver's admin
 * adjustments not yet in a payout (payoutId null), newest first, so a reload or another admin sees them before the run.
 */
export async function pendingPayoutAdjustments(ex: Executor, who: Principal, driverId: string): Promise<{ items: PayoutAdjustmentView[] }> {
  const driver = await ex.selectFrom("drivers").select(["zone_ids"]).where("driver_id", "=", driverId).executeTakeFirst();
  if (!driver) throw notFound("No such driver.", "driver_not_found");
  const zone = driver.zone_ids[0] ?? null;
  if (zone && !adminCoversZone(who, zone)) throw new ApiError("forbidden", "This zone is outside your scope.", { reason: "zone_out_of_scope" });
  const rows = await ex
    .selectFrom("payout_adjustments as a")
    .innerJoin("earnings_entries as e", "e.entry_id", "a.entry_id")
    .leftJoin("trips as t", "t.trip_id", "a.trip_id")
    .select(["a.adjustment_id", "a.type", "a.reason", "a.trip_id", "a.currency", "a.amount_minor", "a.created_at", "t.ended_at", "t.created_at as trip_created_at"])
    .where("a.driver_id", "=", driverId)
    .where("e.payout_id", "is", null)
    .orderBy("a.created_at", "desc")
    .orderBy("a.adjustment_id", "desc")
    .limit(200)
    .execute();
  return {
    items: rows.map((r) => ({
      adjustmentId: r.adjustment_id,
      type: r.type,
      label: r.reason,
      ...(r.trip_id ? { tripId: r.trip_id, tripDate: iso((r.ended_at ?? r.trip_created_at)!) } : {}),
      amount: { amountMinor: Number(r.amount_minor), currency: r.currency },
      createdAt: iso(r.created_at),
      payoutId: null,
    })),
  };
}
