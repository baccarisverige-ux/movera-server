import { sql } from "kysely";
import type { Db } from "../db/db.js";
import { driverInvoiceUse } from "../drivers/payMoveraStripe.js";
import { riderFeeUse } from "../riders/feeStripe.js";
import { cardFlows, cardStripeApi } from "./rideCard.js";
import { StripeRefused, type StripePurpose } from "./stripe.js";
import { applyIntentEvent, askAboutPayment, handleStripeEvent, type StripeUse } from "./stripeWebhook.js";

/**
 * L-FEE-WEBHOOK-ONLY (2026-12-22): a rider's fee and a driver's invoice paid by Stripe became paid only by Stripe's message
 * to the server. A lost message left the rider owing money she had paid. The card job reads each payment without a last
 * word again and records what it sees exactly as the message does (applyIntentEvent, under the same locks), so the two
 * can never count twice.
 *   - first 5 minutes after it was made (the message normally comes first), then after as long again as it is old, at
 *     least 10 minutes and at most 6 hours; once a day when it is older than 30 days (she can still pay it);
 *   - a payment cancelled or failed HERE is read too: she may have paid it at Stripe at the same moment;
 *   - paid, cancelled at Stripe, or another amount (marked for the admin) is the last word: never read again;
 *   - no answer, or a payment Stripe does not know: nothing changes, read again later. No alert.
 *   - a refund an admin asked (refund_pending) is read too, also after the payment's last word: L-FEE-REFUND-WEBHOOK. Given
 *     back in full = refunded, exactly as the message does; not yet, or another amount = still pending, read again later.
 *   - a refund an admin asked that FAILED at Stripe is read too (refundStatus): recorded as its message would be.
 *   - Q92 (2026-12-23): for 14 days after a refund its own state is asked once a day, then once a week up to day 90
 *     (small find 00:57); a late failure is recorded as its message would be. Reads only.
 *   - L-REFUND-BY-HAND-STRIPE (2026-12-23): a paid payment is read too, in its first 180 days, for a refund made by hand
 *     at Stripe and never asked here. It is recorded exactly as Stripe's message (charge.refunded) records it: only a
 *     refund of what the message counts (the whole payment, or the overpaid part of a paid-twice one); another amount
 *     changes nothing, as with the message.
 *   - Small find 21:08: a paid payment whose own refund failed is read by its list of refunds; one made by hand that
 *     succeeded is recorded as its message would be.
 *   - v0.18.356: a payment with a late word of Stripe that could not be asked about when it came (stripeWebhook.ts) is
 *     asked about first. And what was given back is the sum of the refunds Stripe lists as succeeded: the charge's own
 *     total can still count one that failed.
 */
export const BY_HAND_DAYS = 180;
/** Q92 (leading 2026-12-23): days after a refund during which its own state is asked again, once a day. */
export const LATE_FAIL_DAYS = 14;
/**
 * Small find 00:57 (L): a refund can fail later than 14 days (its message lost = never seen). From day 14 to day 90 after
 * the refund its own state is asked once a WEEK (about 11 more asks per refund); past day 90 it is not read any more.
 */
export const LATE_FAIL_WEEKLY_DAYS = 90;
const USES: Record<StripePurpose, StripeUse> = { rider_fee: riderFeeUse, driver_invoice: driverInvoiceUse };

async function askAboutLateWords(db: Db, now: Date, limit: number): Promise<void> {
  const due = await db.selectFrom("stripe_payments").innerJoin("stripe_events", (j) => j.on(sql<boolean>`stripe_events.event_id = 'ask_payment:' || stripe_payments.payment_intent_id`))
    .select("payment_intent_id").where("received_at", "<=", new Date(now.getTime() - 10 * 60_000)).orderBy("received_at").limit(limit).execute();
  for (const { payment_intent_id: id } of due) {
    // Written first: one that Stripe does not answer about goes to the back of the list.
    await db.updateTable("stripe_events").set({ received_at: now }).where("event_id", "=", `ask_payment:${id}`).execute();
    try {
      await askAboutPayment(db, USES, id, now);
    } catch (error) {
      console.warn(JSON.stringify({ msg: "card job: a late word about a payment could not be asked about; asked again later", paymentIntentId: id, error: (error as Error).message.slice(0, 200) }));
    }
  }
}

/** Small find 01:14: how many payments were read this round, and how many became paid (for the round's count line). */
export async function rereadStripePayments(db: Db, now: Date, limit = 50): Promise<{ read: number; recorded: number }> {
  const card = cardFlows();
  if (!card) return { read: 0, recorded: 0 };
  const due = await db.selectFrom("stripe_payments").select(["payment_intent_id", "status", "refund_id", "amount_minor", "currency"])
    .where((eb) => eb.or([eb("status", "=", "refund_pending"), eb.and([eb("status", "=", "refunded"), eb("refund_id", "is not", null), eb("refunded_at", ">", new Date(now.getTime() - LATE_FAIL_WEEKLY_DAYS * 86_400_000)), eb.or([eb("last_read_at", "is", null), eb.and([eb("refunded_at", ">", new Date(now.getTime() - LATE_FAIL_DAYS * 86_400_000)), eb("last_read_at", "<=", new Date(now.getTime() - 86_400_000))]), eb("last_read_at", "<=", new Date(now.getTime() - 7 * 86_400_000))])]), eb.and([eb("status", "=", "succeeded"), eb("created_at", ">", new Date(now.getTime() - BY_HAND_DAYS * 86_400_000))]), eb.and([eb("status", "in", ["requires_payment", "processing", "failed", "canceled"]), eb("read_final", "=", false)])]))
    .where(sql<boolean>`created_at <= ${now}::timestamptz - interval '5 minutes'`)
    .where(sql<boolean>`(last_read_at IS NULL OR last_read_at <= ${now}::timestamptz - CASE WHEN created_at < ${now}::timestamptz - interval '30 days' THEN interval '1 day' ELSE least(greatest(last_read_at - created_at, interval '10 minutes'), interval '6 hours') END)`)
    .orderBy(sql`last_read_at NULLS FIRST`).orderBy("created_at").limit(limit).execute();
  let recorded = 0;
  await askAboutLateWords(db, now, limit);
  for (const { payment_intent_id: id, status, refund_id: refundId, amount_minor: amount, currency } of due) {
    // Written first: a payment whose read fails goes to the back of the list, never in front of the others.
    await db.updateTable("stripe_payments").set({ last_read_at: now }).where("payment_intent_id", "=", id).execute();
    try {
      if (status === "refunded") {
        // Q92: a refund Stripe confirmed can still fail days later. Reads only: never a new refund here. A failure is
        // recorded as its message would be (the alert, the payment and the fee paid again), once.
        const api = cardStripeApi();
        if (!refundId || !api?.refundStatus) continue;
        const own = await api.refundStatus(refundId);
        if (own.status !== "failed" && own.status !== "canceled") continue;
        const object = { id: refundId, object: "refund", payment_intent: id, status: own.status, amount: Number(amount), currency: currency.toLowerCase() };
        await db.transaction().execute((trx) => handleStripeEvent(trx, USES, { id: `reread:${refundId}:${own.status}`, type: "refund.updated", data: { object } } as never, now));
        continue;
      }
      if (status === "refund_pending" || status === "succeeded") {
        const back = await card.refundedOf(id);
        // L-FEE-REFUND-READER-PROOF (2026-12-23): a payment with its own refund id is "refunded" only when THAT refund says
        // succeeded; Stripe can still count a failed one in amount_refunded, and the reader must not undo the undo (Q78).
        const api = cardStripeApi();
        if (refundId && api?.refundStatus) {
          const own = await api.refundStatus(refundId);
          if (own.status === "failed" || own.status === "canceled") {
            // The admin's refund FAILED and its message never came: read as that message (the alert, paid again), once.
            if (status === "refund_pending") {
              const object = { id: refundId, object: "refund", payment_intent: id, status: own.status, amount: Number(amount), currency: currency.toLowerCase() };
              await db.transaction().execute((trx) => handleStripeEvent(trx, USES, { id: `reread:${refundId}:${own.status}`, type: "refund.updated", data: { object } } as never, now));
              continue;
            }
            // Small find 21:08 (L and the boss): its own refund failed (already recorded: paid again), then the staff gave
            // it back by hand at Stripe and that message was lost. amount_refunded may still count the failed refund, so
            // only the refunds Stripe lists as succeeded count; recorded exactly as the message (charge.refunded) does.
            if (status === "succeeded" && api.refundsOf) {
              const done = (await api.refundsOf(id)).filter((r) => r.status === "succeeded" && r.id !== refundId).reduce((sum, r) => sum + r.amountMinor, 0);
              if (done > 0) await db.transaction().execute((trx) => applyIntentEvent(trx, USES, "charge.refunded", { payment_intent: id, amount_refunded: done, currency: back.currency || currency }, now));
            }
            continue;
          }
          if (own.status !== "succeeded") continue;
        }
        if (back.amountRefundedMinor <= 0) continue;
        const listed = (await api?.refundsOf?.(id)) ?? [];
        const given = listed.length > 0 ? listed.filter((r) => r.status === "succeeded").reduce((sum, r) => sum + r.amountMinor, 0) : back.amountRefundedMinor;
        if (given <= 0) continue;
        await db.transaction().execute((trx) => applyIntentEvent(trx, USES, "charge.refunded", { payment_intent: id, amount_refunded: given, currency: back.currency }, now));
        continue;
      }
      const seen = await card.retrieveIntent(id);
      if (seen.status !== "succeeded" && seen.status !== "canceled" && seen.status !== "processing") continue;
      const object = { id, amount: seen.amountMinor, amount_received: seen.amountReceivedMinor, currency: seen.currency };
      await db.transaction().execute(async (trx) => {
        await applyIntentEvent(trx, USES, `payment_intent.${seen.status}`, object, now);
        if (seen.status !== "processing") await trx.updateTable("stripe_payments").set({ read_final: true }).where("payment_intent_id", "=", id).execute();
      });
      if (seen.status === "succeeded") recorded++;
    } catch (error) {
      console.warn(JSON.stringify({ msg: "card job: a payment could not be read again; tried later", paymentIntentId: id, unknown: error instanceof StripeRefused, error: (error as Error).message.slice(0, 200) }));
    }
  }
  return { read: due.length, recorded };
}
