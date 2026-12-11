import type { Executor } from "../db/db.js";

/**
 * v0.18.209 (contract.json#moveraCredit.payoutParts; Fable build order B): Payout.moveraParts, one row per movera_credit
 * entry of a payout { tripId, endedAt, receiptNumber?, amount } (signed: a reversal is its own negative row), so the rows
 * add up to the payout's movera_credit line exactly. Driver and admin views; absent on a payout without such entries. An
 * entry belongs to one payout only (earnings_entries.payout_id) and is never edited, so a row never moves; a paid payout's
 * rows are also frozen with its summary (payoutSummary.ts frozenSummaries).
 */
export type MoveraPart = { tripId: string; endedAt: string; receiptNumber?: string; amount: { amountMinor: number; currency: string } };

/** The Movera parts of these payouts (one read for the page), ordered by the trip end, then trip, the credit first. */
export async function moveraPartsOf(ex: Executor, payoutIds: readonly string[]): Promise<Map<string, MoveraPart[]>> {
  const out = new Map<string, MoveraPart[]>();
  if (payoutIds.length === 0) return out;
  const rows = await ex
    .selectFrom("earnings_entries as e")
    .leftJoin("trips as t", "t.trip_id", "e.trip_id")
    .select(["e.payout_id", "e.trip_id", "e.amount_minor", "e.currency", "e.at", "t.ended_at", "t.receipt_number"])
    .where("e.kind", "=", "movera_credit")
    .where("e.payout_id", "in", payoutIds)
    .execute();
  const parts = rows
    .filter((r) => r.payout_id !== null && r.trip_id !== null)
    .map((r) => ({ payoutId: r.payout_id!, endedAt: new Date(r.ended_at ?? r.at), part: { tripId: r.trip_id!, receiptNumber: r.receipt_number, amountMinor: Number(r.amount_minor), currency: r.currency } }))
    .sort((a, b) => a.endedAt.getTime() - b.endedAt.getTime() || (a.part.tripId < b.part.tripId ? -1 : a.part.tripId > b.part.tripId ? 1 : 0) || b.part.amountMinor - a.part.amountMinor);
  for (const { payoutId, endedAt, part } of parts) {
    const row: MoveraPart = { tripId: part.tripId, endedAt: endedAt.toISOString(), ...(part.receiptNumber ? { receiptNumber: part.receiptNumber } : {}), amount: { amountMinor: part.amountMinor, currency: part.currency } };
    out.set(payoutId, [...(out.get(payoutId) ?? []), row]);
  }
  return out;
}

/** A paid payout's frozen rows (payouts.paid_summary.moveraParts), when it has them. */
export const frozenPartsOf = (p: { status?: string; paid_summary?: unknown }): MoveraPart[] | undefined =>
  p.status === "paid" && p.paid_summary !== null && typeof p.paid_summary === "object" && Array.isArray((p.paid_summary as { moveraParts?: unknown }).moveraParts)
    ? ((p.paid_summary as { moveraParts: MoveraPart[] }).moveraParts)
    : undefined;
