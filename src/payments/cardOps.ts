import type { Db } from "../db/db.js";
import { CardDeclined } from "./stripe.js";
import "./cardSchema.js";

/**
 * Fable deep audit C1 / H3 (2026-12-14): the outbox of the card job's Stripe money calls. Each call is
 *   1. written first (card_ops row, op_key = the Stripe idempotency key) in its own short write, no row lock held;
 *   2. sent to Stripe (no database transaction open, no lock held);
 *   3. its answer recorded on the row (done = paid / held / sent, declined = the card or Stripe refused).
 * A run that dies between 2 and 3 finds the row next time and sends the same key (Stripe answers the same). Stripe keeps
 * idempotency keys about 24 h, so a row older than RECHECK_AFTER_MS is first checked against Stripe's real state (the
 * PaymentIntent by metadata op, the transfer by transfer_group): found = recorded, never sent twice.
 */
export const RECHECK_AFTER_MS = 20 * 60 * 60 * 1000;

export type OpAnswer = { id: string; ok: boolean; result?: Record<string, unknown> };
export type OpRow = { status: "pending" | "done" | "declined"; stripeId: string | null; result: Record<string, unknown>; payload: unknown };

const read = async (db: Db, key: string): Promise<(OpRow & { createdAt: Date }) | undefined> => {
  const row = await db.selectFrom("card_ops").select(["status", "stripe_id", "result", "payload", "created_at"]).where("op_key", "=", key).executeTakeFirst();
  return row ? { status: row.status, stripeId: row.stripe_id, result: (row.result ?? {}) as Record<string, unknown>, payload: row.payload, createdAt: row.created_at } : undefined;
};

/** Writes the op row once (the first payload wins) and returns it. */
export async function claimOp(db: Db, op: { key: string; kind: string; ref: string; payload?: unknown }, now: Date): Promise<OpRow & { createdAt: Date }> {
  await db
    .insertInto("card_ops")
    .values({ op_key: op.key, kind: op.kind, ref_id: op.ref, status: "pending", stripe_id: null, result: null, payload: op.payload === undefined ? null : JSON.stringify(op.payload), created_at: now, done_at: null })
    .onConflict((oc) => oc.column("op_key").doNothing())
    .execute();
  return (await read(db, op.key))!;
}

/** Records the answer (only on a pending row: a second copy's answer never overwrites the first). */
export async function recordOp(db: Db, key: string, answer: OpAnswer | null, now: Date): Promise<OpRow> {
  await db
    .updateTable("card_ops")
    .set({ status: answer?.ok ? "done" : "declined", stripe_id: answer?.id ?? null, result: JSON.stringify(answer?.result ?? {}), done_at: now })
    .where("op_key", "=", key)
    .where("status", "=", "pending")
    .execute();
  return (await read(db, key))!;
}

/**
 * One Stripe money call through the outbox. `send` makes the call with idempotency key op.key; `find` asks Stripe
 * whether it was already made (used only for a row older than RECHECK_AFTER_MS). A refused card is `declined`; any other
 * error leaves the row pending and is thrown (the next run tries again with the same key).
 */
export async function stripeOnce(db: Db, op: { key: string; kind: string; ref: string; payload?: unknown }, now: Date, send: () => Promise<OpAnswer>, find: () => Promise<OpAnswer | null>): Promise<OpRow> {
  const row = await claimOp(db, op, now);
  if (row.status !== "pending") return row;
  if (now.getTime() - row.createdAt.getTime() > RECHECK_AFTER_MS) {
    const found = await find();
    if (found) return recordOp(db, op.key, found, now);
  }
  let answer: OpAnswer;
  try {
    answer = await send();
  } catch (e) {
    if (!(e instanceof CardDeclined)) throw e;
    return recordOp(db, op.key, null, now);
  }
  return recordOp(db, op.key, answer, now);
}
