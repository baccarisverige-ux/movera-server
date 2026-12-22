import { eraseWalletAgreements } from "./walletAgreement.js";
import { sql } from "kysely";
import type { Db } from "../db/db.js";
import { noteFailure, noteSuccess, notBackedOff, stripeOnce } from "./cardOps.js";
import { cardFlows } from "./rideCard.js";
import type { StripeCardApi } from "./stripe.js";
import "./cardSchema.js";

/**
 * Fable research M6 (2026-12-15, GDPR; contract.json#cardPayments.erasure): an erased rider's Stripe customer is deleted.
 * The erase (accounts/deletion.ts) queues a card_ops row customer_delete:<rider>; this card job part deletes the
 * customer at Stripe with no transaction open (outbox, once), then removes the customer row and marks her cards
 * removed. A rider with an open card debt (open / next_payment) or a ride still held on her card keeps the customer
 * until that is settled (the row waits).
 */
export async function eraseStripeCustomers(db: Db, now: Date, limit = 50): Promise<number> {
  const card = cardFlows();
  if (!card?.deleteCustomer) return 0;
  const due = await db
    .selectFrom("card_ops")
    .select(["op_key", "ref_id", "payload"])
    .where("kind", "=", "customer_delete")
    .where("status", "=", "pending")
    .where(notBackedOff(sql<string>`card_ops.op_key`, now))
    .where(({ not, exists, selectFrom }) => not(exists(selectFrom("rider_card_debts").select("debt_id").whereRef("rider_card_debts.rider_id", "=", "card_ops.ref_id").where("status", "in", ["open", "next_payment", "disputed"]))))
    .where(({ not, exists, selectFrom }) => not(exists(selectFrom("trips").select("trip_id").whereRef("trips.rider_id", "=", "card_ops.ref_id").where("card_state", "=", "held"))))
    .orderBy("created_at")
    .limit(limit)
    .execute();
  let deleted = 0;
  for (const row of due) {
    const customerId = String(((row.payload ?? {}) as { customerId?: unknown }).customerId ?? "");
    if (!customerId) continue;
    try {
      await detachCards(db, card, row.ref_id, now);
      const op = await stripeOnce(db, { key: row.op_key, kind: "customer_delete", ref: row.ref_id }, now, async () => {
        await card.deleteCustomer!(customerId);
        return { id: customerId, ok: true };
      }, async () => null);
      if (op.status !== "done") continue;
      await db.transaction().execute(async (trx) => {
        await trx.deleteFrom("rider_stripe_customers").where("rider_id", "=", row.ref_id).where("customer_id", "=", customerId).execute();
        // Fable follow-up: her card rows keep no card details (the rows stay as records, removed; last4 "0000" because
        // the column must hold four digits, CHECK in 0172).
        await trx.updateTable("rider_cards").set({ brand: "", last4: "0000", exp_month: null, exp_year: null, consent_text: null, removed_at: sql`coalesce(removed_at, ${now})` }).where("rider_id", "=", row.ref_id).execute();
        // P1 step 8(b) B6: her trips lose the card brand + last 4 with her card data (trips themselves are kept).
        await trx.updateTable("trips").set({ payment_card_brand: null, payment_card_last4: null }).where("rider_id", "=", row.ref_id).where("payment_card_brand", "is not", null).execute();
        await eraseWalletAgreements(trx, row.ref_id); // v0.18.226 P1 step 6 (cardPayments.walletAgreement.erasure)
        // v0.18.230: a detach that got no clear answer is done now: Stripe's customer delete detached every card with it.
        await trx.updateTable("card_ops").set({ status: "done", result: JSON.stringify({ byCustomerDelete: true }), done_at: now, lease_until: null }).where("kind", "=", "pm_detach").where("ref_id", "=", row.ref_id).where("status", "=", "pending").execute();
      });
      await noteSuccess(db, row.op_key, now);
      deleted++;
    } catch (error) {
      // Fable follow-up: a failure waits for the card job's normal back-off (card_job_failures), one item never stops the others.
      await noteFailure(db, row.op_key, error, now).catch(() => 0);
      console.warn(JSON.stringify({ msg: "card erase: customer delete failed; tried again after the back-off", ref: row.op_key, error: (error as Error).message.slice(0, 200) }));
    }
  }
  return deleted;
}

/**
 * v0.18.230 (contract.json#debtWallet.erasedRider.afterWriteOff): before the customer delete, each saved card of the
 * erased rider that is not removed is detached at Stripe once (outbox key pm_detach:<pm>, no transaction open), so the
 * card is gone even while the customer delete waits for a retry. Stripe's customer delete detaches the cards too, so a
 * refusal (already detached / not found, HTTP 400) counts as done, and any other failure never blocks the customer
 * delete; it is resent only if the customer delete is retried, and the customer delete that succeeds detaches the card
 * (its op is closed then).
 */
async function detachCards(db: Db, card: StripeCardApi, riderId: string, now: Date): Promise<void> {
  const cards = await db.selectFrom("rider_cards").select("payment_method_id").where("rider_id", "=", riderId).where("removed_at", "is", null).execute();
  for (const c of cards) {
    const key = `pm_detach:${c.payment_method_id}`;
    try {
      // A refusal (StripeRefused) is recorded by the outbox as answered (declined): done, never sent again.
      await stripeOnce(db, { key, kind: "pm_detach", ref: riderId }, now, async () => {
        await card.detachPaymentMethod(c.payment_method_id);
        return { id: c.payment_method_id, ok: true };
      }, async () => null);
    } catch (error) {
      // No clear answer (an outage, or a 404 the client cannot tell apart): the customer delete still runs and detaches it.
      console.warn(JSON.stringify({ msg: "card erase: card detach got no answer; the customer delete detaches it", ref: key, error: (error as Error).message.slice(0, 200) }));
    }
  }
}
