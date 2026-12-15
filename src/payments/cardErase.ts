import { sql } from "kysely";
import type { Db } from "../db/db.js";
import { notBackedOff, stripeOnce } from "./cardOps.js";
import { cardFlows } from "./rideCard.js";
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
    .where(({ not, exists, selectFrom }) => not(exists(selectFrom("rider_card_debts").select("debt_id").whereRef("rider_card_debts.rider_id", "=", "card_ops.ref_id").where("status", "in", ["open", "next_payment"]))))
    .where(({ not, exists, selectFrom }) => not(exists(selectFrom("trips").select("trip_id").whereRef("trips.rider_id", "=", "card_ops.ref_id").where("card_state", "=", "held"))))
    .orderBy("created_at")
    .limit(limit)
    .execute();
  let deleted = 0;
  for (const row of due) {
    const customerId = String(((row.payload ?? {}) as { customerId?: unknown }).customerId ?? "");
    if (!customerId) continue;
    const op = await stripeOnce(db, { key: row.op_key, kind: "customer_delete", ref: row.ref_id }, now, async () => {
      await card.deleteCustomer!(customerId);
      return { id: customerId, ok: true };
    }, async () => null);
    if (op.status !== "done") continue;
    await db.transaction().execute(async (trx) => {
      await trx.deleteFrom("rider_stripe_customers").where("rider_id", "=", row.ref_id).where("customer_id", "=", customerId).execute();
      await trx.updateTable("rider_cards").set({ removed_at: now }).where("rider_id", "=", row.ref_id).where("removed_at", "is", null).execute();
    });
    deleted++;
  }
  return deleted;
}
