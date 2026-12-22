import { sql } from "kysely";
import type { Db } from "../db/db.js";
import { driverInvoiceUse } from "../drivers/payMoveraStripe.js";
import { riderFeeUse } from "../riders/feeStripe.js";
import { cardFlows } from "./rideCard.js";
import { StripeRefused, type StripePurpose } from "./stripe.js";
import { applyIntentEvent, type StripeUse } from "./stripeWebhook.js";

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
 * A refund still waits for Stripe's message (charge.refunded).
 */
const USES: Record<StripePurpose, StripeUse> = { rider_fee: riderFeeUse, driver_invoice: driverInvoiceUse };

export async function rereadStripePayments(db: Db, now: Date, limit = 50): Promise<number> {
  const card = cardFlows();
  if (!card) return 0;
  const due = await db.selectFrom("stripe_payments").select("payment_intent_id")
    .where("status", "in", ["requires_payment", "processing", "failed", "canceled"]).where("read_final", "=", false)
    .where(sql<boolean>`created_at <= ${now}::timestamptz - interval '5 minutes'`)
    .where(sql<boolean>`(last_read_at IS NULL OR last_read_at <= ${now}::timestamptz - CASE WHEN created_at < ${now}::timestamptz - interval '30 days' THEN interval '1 day' ELSE least(greatest(last_read_at - created_at, interval '10 minutes'), interval '6 hours') END)`)
    .orderBy(sql`last_read_at NULLS FIRST`).orderBy("created_at").limit(limit).execute();
  let recorded = 0;
  for (const { payment_intent_id: id } of due) {
    // Written first: a payment whose read fails goes to the back of the list, never in front of the others.
    await db.updateTable("stripe_payments").set({ last_read_at: now }).where("payment_intent_id", "=", id).execute();
    try {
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
  return recorded;
}
