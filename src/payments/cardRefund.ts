import { sql } from "kysely";
import type { Db, Executor, Trx } from "../db/db.js";
import { alertOnce } from "./cardEvents.js";
import { notBackedOff, stripeOnce, type OpAnswer } from "./cardOps.js";
import { closeFailedRefund, REFUND_FINAL_NO } from "./cardRefundOutcome.js";
import type { StripeApi } from "./stripe.js";
import "./cardSchema.js";
import { dropSmallDebt } from "./cardDebtSmall.js";

/**
 * Fable 2 M1 (contract.json#cardPayments.refunds): the card part of a refund.
 *   - Each money piece the card paid for a trip is a done card_ops row: the capture of the main hold and of each extra
 *     hold (route changes), the off-session charge of the rest (ride_extra) and the charges of its card debt. Its stored
 *     payload holds the amount (and, for a capture, the PaymentIntent).
 *   - A refund is spread over those pieces (newest first), never more on a piece than it took less what was refunded on
 *     it before, so the card never gets back more than it paid.
 *   - It is QUEUED (card_ops kind refund, pending) inside the refund's transaction, and sent by the card job with no
 *     transaction open (M10). Stripe off = it stays queued, never recorded as sent. Stripe refusing it = an alert.
 *   - A refund while the card is still held is not a Stripe refund: the end of the trip captures less (rideCard.settleTrip
 *     reads trips.refunded_minor); a card debt of the trip is lowered first (waived when nothing is left), so it is
 *     never charged after the refund.
 */
type Piece = { intentId: string; amount: number; refunded: number };

const num = (v: unknown): number => (typeof v === "number" ? v : Number(v ?? 0));

/** What the card paid for this trip, piece by piece (newest first), with what was already refunded on each. */
export async function cardPiecesOf(ex: Executor, tripId: string): Promise<Piece[]> {
  const debtIds = (await ex.selectFrom("rider_card_debts").select("debt_id").where("trip_id", "=", tripId).execute()).map((d) => d.debt_id);
  const paid = await ex
    .selectFrom("card_ops")
    .select(["kind", "stripe_id", "payload", "created_at"])
    .where("status", "=", "done")
    .where("kind", "in", ["capture", "charge"])
    .where((eb) => (debtIds.length > 0 ? eb.or([eb("ref_id", "=", tripId), eb("ref_id", "in", debtIds)]) : eb("ref_id", "=", tripId)))
    .orderBy("created_at", "desc")
    .execute();
  const refundOps = await ex.selectFrom("card_ops").select(["payload"]).where("kind", "=", "refund").where("ref_id", "=", tripId).where("status", "<>", "declined").execute();
  const refundedOn = new Map<string, number>();
  for (const r of refundOps) {
    const p = (r.payload ?? {}) as { paymentIntentId?: string; amountMinor?: number };
    if (p.paymentIntentId) refundedOn.set(p.paymentIntentId, (refundedOn.get(p.paymentIntentId) ?? 0) + num(p.amountMinor));
  }
  const pieces: Piece[] = [];
  for (const op of paid) {
    const p = (op.payload ?? {}) as { paymentIntentId?: string; amountMinor?: number };
    const intentId = op.kind === "capture" ? p.paymentIntentId ?? op.stripe_id : op.stripe_id;
    const amount = num(p.amountMinor);
    if (!intentId || amount <= 0) continue;
    pieces.push({ intentId, amount, refunded: refundedOn.get(intentId) ?? 0 });
  }
  if (pieces.length === 0) {
    // A trip captured before the outbox kept amounts: its main hold, by what the trip says was captured.
    const t = await ex.selectFrom("trips").select(["payment_intent_id", "card_captured_minor"]).where("trip_id", "=", tripId).executeTakeFirst();
    if (t?.payment_intent_id && num(t.card_captured_minor) > 0) pieces.push({ intentId: t.payment_intent_id, amount: num(t.card_captured_minor), refunded: refundedOn.get(t.payment_intent_id) ?? 0 });
  }
  return pieces;
}

/** Queues `amount` back on one known charge (an over-charge found later). Returns what was queued. */
export async function queueRefundOn(trx: Executor, tripId: string, intentId: string, amount: number, now: Date): Promise<number> {
  const piece = (await cardPiecesOf(trx, tripId)).find((p) => p.intentId === intentId);
  const room = piece ? piece.amount - piece.refunded : amount;
  const back = Math.min(amount, Math.max(0, room));
  if (back > 0) await insertRefundOp(trx, tripId, intentId, back, now);
  return back;
}

/** Queues `amount` back to the card over the trip's pieces (never more than the pieces took). Returns what was queued. */
export async function queueCardRefund(trx: Executor, tripId: string, amount: number, now: Date, refundId?: string): Promise<number> {
  const pieces = await cardPiecesOf(trx, tripId);
  // Fable money check 2026-12-29 fault 5 (contract.json#cardPayments.refundRealMoneyCap): never more real money back
  // than the card brought in. What the card paid, less what went back to the card (refund steps not declined), less the
  // real money already given back another way (Swish, bank, hers to choose: a failed card refund ends there), less the
  // money the bank took back in a lost dispute. The rest of a refund falls to the credit rule (creditPart.ts).
  const otherReal = await trx.selectFrom("refunds").select(sql<string>`coalesce(sum(amount_minor), 0)`.as("n")).where("trip_id", "=", tripId).where("status", "=", "done").where(sql<boolean>`destination IS DISTINCT FROM 'card' AND destination IS DISTINCT FROM 'wallet'`).executeTakeFirstOrThrow();
  const lost = await trx.selectFrom("card_disputes").select(sql<string>`coalesce(sum(amount_minor), 0)`.as("n")).where("trip_id", "=", tripId).where("status", "=", "lost").executeTakeFirstOrThrow();
  const room = pieces.reduce((sum, p) => sum + p.amount - p.refunded, 0) - Number(otherReal.n) - Number(lost.n);
  let left = Math.min(amount, Math.max(0, room));
  const asked = left;
  for (const piece of pieces) {
    if (left <= 0) break;
    const back = Math.min(left, piece.amount - piece.refunded);
    if (back <= 0) continue;
    await insertRefundOp(trx, tripId, piece.intentId, back, now, refundId);
    left -= back;
  }
  return asked - left;
}

async function insertRefundOp(trx: Executor, tripId: string, intentId: string, amount: number, now: Date, refundId?: string): Promise<void> {
  const n = await trx.selectFrom("card_ops").select((eb) => eb.fn.countAll<string>().as("n")).where("kind", "=", "refund").where("ref_id", "=", tripId).executeTakeFirstOrThrow();
  const key = `card_refund:${tripId}:${intentId}:${Number(n.n) + 1}`;
  await trx
    .insertInto("card_ops")
    .values({ op_key: key, kind: "refund", ref_id: tripId, status: "pending", stripe_id: null, result: null, payload: JSON.stringify({ paymentIntentId: intentId, amountMinor: amount, ...(refundId ? { refundId } : {}) }), created_at: now, done_at: null })
    .execute();
}

/**
 * The card part of an admin refund (admin/trips.ts createRefund, in its transaction; the trip row is locked there).
 * Held card: nothing at Stripe now (the capture at the end takes less). Otherwise the trip's open card debt is lowered
 * first, and the rest is queued back on the card pieces.
 */
export async function queueTripRefund(trx: Trx, trip: { trip_id: string; payment_intent_id?: string | null; card_state?: string | null }, refundMinor: number, now: Date, refundId?: string): Promise<{ debtCut: number; queued: number }> {
  // A card ride that never had a hold (payment audit 6) has no payment_intent_id: its charge is a card_ops piece.
  if (!trip.card_state || trip.card_state === "held" || trip.card_state === "released") return { debtCut: 0, queued: 0 };
  let left = refundMinor;
  let debtCut = 0;
  const debt = await trx.selectFrom("rider_card_debts").select(["debt_id", "amount_minor"]).where("trip_id", "=", trip.trip_id).where("status", "in", ["open", "next_payment", "disputed"]).forUpdate().executeTakeFirst();
  if (debt) {
    debtCut = Math.min(left, Number(debt.amount_minor));
    left -= debtCut;
    const rest = Number(debt.amount_minor) - debtCut;
    await trx
      .updateTable("rider_card_debts")
      .set(rest > 0 ? { amount_minor: rest } : { status: "waived", next_retry_at: null, paid_at: now, paid_by: "refund" })
      .where("debt_id", "=", debt.debt_id)
      .execute();
    if (rest > 0) await dropSmallDebt(trx, debt.debt_id, now); // a rest too small to charge: Movera carries it
  }
  const queued = left > 0 ? await queueCardRefund(trx, trip.trip_id, left, now, refundId) : 0;
  return { debtCut, queued };
}

/** The card job: queued card refunds are sent (no transaction open). Stripe off = left queued. */
export async function sendQueuedRefunds(db: Db, server: StripeApi | null, now: Date, limit = 50): Promise<number> {
  if (!server) return 0;
  const queued = await db
    .selectFrom("card_ops")
    .select(["op_key", "ref_id", "payload"])
    .where("kind", "=", "refund")
    .where("status", "=", "pending")
    .where(notBackedOff(sql<string>`card_ops.op_key`, now))
    .orderBy("created_at")
    .limit(limit)
    .execute();
  // Plan job 13: Stripe's own status is kept; "pending" is not given yet (its event tells the end).
  const answer = (x: { id: string; status?: string }): OpAnswer => ({ id: x.id, ok: x.status !== "failed" && x.status !== "canceled", result: { stripeStatus: x.status ?? "succeeded" } });
  let sent = 0;
  for (const q of queued) {
    const p = (q.payload ?? {}) as { paymentIntentId: string; amountMinor: number };
    const op = await stripeOnce<{ paymentIntentId: string; amountMinor: number }>(
      db,
      { key: q.op_key, kind: "refund", ref: q.ref_id, payload: p },
      now,
      // Fable security M2: the refund names its outbox key (metadata op); a row older than Stripe's key memory looks for
      // it among the PaymentIntent's refunds first (found = done, never a second refund).
      async (stored) => answer(await server.refund({ paymentIntentId: stored.paymentIntentId, amountMinor: stored.amountMinor, idempotencyKey: q.op_key, metadata: { op: q.op_key } })),
      async () => {
        const found = server.findRefundByOp ? await server.findRefundByOp(p.paymentIntentId, q.op_key) : null;
        return found ? answer(found) : null;
      },
    );
    if (op.status === "done") sent++;
    if (op.status === "declined") {
      const trip = await db.selectFrom("trips").select(["zone_id"]).where("trip_id", "=", q.ref_id).executeTakeFirst();
      await alertOnce(db, `refund_refused:${q.op_key}`, { zoneId: trip?.zone_id ?? null, tripId: q.ref_id, title: "A card refund was refused by Stripe", detail: `${q.op_key}` }, now);
      // Stripe took it and says failed or canceled: a final no about her card, so the money is hers to choose another way.
      // Stripe refused the request itself: that says nothing about her card. It stops here: a person looks (failedCardRefunds).
      if (REFUND_FINAL_NO.includes(String(op.result["stripeStatus"] ?? ""))) await db.transaction().execute((trx) => closeFailedRefund(trx, q.op_key, "refused", now));
    }
  }
  return sent;
}

/** What is still queued / sent / refused back to the card for a trip (admin trip view, M8). */
export async function cardRefundState(ex: Executor, tripId: string): Promise<{ queuedMinor: number; sentMinor: number; refusedMinor: number }> {
  const rows = await ex.selectFrom("card_ops").select(["status", "payload"]).where("kind", "=", "refund").where("ref_id", "=", tripId).execute();
  const out = { queuedMinor: 0, sentMinor: 0, refusedMinor: 0 };
  for (const r of rows) {
    const a = num(((r.payload ?? {}) as { amountMinor?: number }).amountMinor);
    if (r.status === "pending") out.queuedMinor += a;
    else if (r.status === "done") out.sentMinor += a;
    else out.refusedMinor += a;
  }
  return out;
}
