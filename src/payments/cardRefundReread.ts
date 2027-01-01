import { sql } from "kysely";
import type { Db } from "../db/db.js";
import { askAboutRefund, refundReported, refundStamp } from "./cardRefundOutcome.js";
import { cardServer } from "./rideCard.js";
import { StripeRefused } from "./stripe.js";

/**
 * L-REFUND-PENDING-TIME (2026-12-23): a card refund Stripe answered with "pending" (or another answer that is not the
 * last word) was learned only from Stripe's event; a lost event left the rider told "on its way" for ever. The card job
 * asks Stripe again about each such refund once it is a day old, then once a day, and records what it hears exactly as
 * the event does (refundReported, under its lock), so the two can never count twice.
 *   - given (succeeded), failed or canceled: the last word, never asked again (refundReported marks it);
 *   - still pending, no answer, or a refund Stripe does not know: nothing changes, asked again the next day. No alert.
 * The time of the last question is kept in the op's own result (lastReadAt): no database step.
 *
 * v0.18.356: a refund with a late word of Stripe that could not be asked about when it came (cardRefundOutcome.ts, ask) is
 * asked about here, also when it is closed, until Stripe gives its last word.
 */
const DAY = "1 day";
/** A late word is asked about when its message comes; the card job takes it after this long, and then again. */
export const ASK_AGAIN = "10 minutes";

async function askAboutLateWords(db: Db, now: Date, limit: number): Promise<number> {
  const due = await db.selectFrom("card_ops").select("op_key").where("kind", "=", "refund").where(sql<boolean>`result->'ask' IS NOT NULL`)
    .where(sql<boolean>`(result->'ask'->>'at')::timestamptz <= ${now}::timestamptz - ${ASK_AGAIN}::interval`)
    .orderBy(sql`result->'ask'->>'at'`).limit(limit).execute();
  let settled = 0;
  for (const { op_key: opKey } of due) {
    // Written first: one that Stripe does not answer about goes to the back of the list.
    await db.updateTable("card_ops").set({ result: sql`jsonb_set(result, '{ask,at}', to_jsonb(${now.toISOString()}::text))` } as never).where("op_key", "=", opKey).where(sql<boolean>`result->'ask' IS NOT NULL`).execute();
    try {
      if (await askAboutRefund(db, cardServer(), opKey, now)) settled++;
    } catch (error) {
      console.warn(JSON.stringify({ msg: "card job: a late word about a refund could not be asked about; asked again later", opKey, error: (error as Error).message.slice(0, 200) }));
    }
  }
  return settled;
}

export async function rereadPendingRefunds(db: Db, now: Date, limit = 50): Promise<number> {
  const server = cardServer();
  if (!server?.refundStatus) return 0;
  let settled = await askAboutLateWords(db, now, limit);
  const due = await db.selectFrom("card_ops").select(["op_key", "stripe_id", "status", "result"])
    .where("kind", "=", "refund").where("status", "=", "done").where("stripe_id", "is not", null)
    .where(sql<boolean>`coalesce(result->>'stripeStatus', 'succeeded') NOT IN ('succeeded', 'failed', 'canceled')`)
    .where(sql<boolean>`coalesce(result->>'closed', 'false') <> 'true'`)
    .where(sql<boolean>`done_at <= ${now}::timestamptz - ${DAY}::interval`)
    .where(sql<boolean>`(result->>'lastReadAt' IS NULL OR (result->>'lastReadAt')::timestamptz <= ${now}::timestamptz - ${DAY}::interval)`)
    .orderBy(sql`result->>'lastReadAt' NULLS FIRST`).orderBy("done_at").limit(limit).execute();
  for (const row of due) {
    const { op_key: opKey, stripe_id: stripeId } = row;
    // Written first: a refund whose question fails waits a day, never in front of the others.
    await db.updateTable("card_ops").set({ result: sql`coalesce(result, '{}'::jsonb) || jsonb_build_object('lastReadAt', ${now.toISOString()}::text)` } as never).where("op_key", "=", opKey).execute();
    try {
      const seen = await server.refundStatus(stripeId!);
      if (!seen.status || seen.status === "pending") continue;
      await db.transaction().execute((trx) => refundReported(trx, { id: seen.id, status: seen.status, opKey }, now, refundStamp(row)));
      settled++;
    } catch (error) {
      console.warn(JSON.stringify({ msg: "card job: a pending refund could not be asked about; asked again tomorrow", opKey, unknown: error instanceof StripeRefused, error: (error as Error).message.slice(0, 200) }));
    }
  }
  return settled;
}
