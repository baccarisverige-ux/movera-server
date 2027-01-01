import { sql, type RawBuilder } from "kysely";
import type { Db, Executor } from "../db/db.js";
import { alertOnce } from "./cardEvents.js";
import { CardDeclined, StripeRefused } from "./stripe.js";
import "./cardSchema.js";

/**
 * Fable deep audit C1 / H3 (2026-12-14): the outbox of the card job's Stripe money calls. Each call is
 *   1. written first (card_ops row, op_key = the Stripe idempotency key) in its own short write, no row lock held;
 *   2. sent to Stripe (no database transaction open, no lock held);
 *   3. its answer recorded on the row (done = paid / held / sent, declined = the card or Stripe refused).
 * A run that dies between 2 and 3 finds the row next time and sends the same key (Stripe answers the same). Stripe keeps
 * idempotency keys about 24 h, so a row older than RECHECK_AFTER_MS is first checked against Stripe's real state (the
 * PaymentIntent by metadata op, the transfer by transfer_group): found = recorded, never sent twice. Stripe's search
 * index can lag about 1 minute behind a new object; that is harmless here, the search only runs 20 h after the call.
 */
export const RECHECK_AFTER_MS = 20 * 60 * 60 * 1000;

export type OpAnswer = { id: string; ok: boolean; result?: Record<string, unknown> };
export type OpRow = { status: "pending" | "done" | "declined"; stripeId: string | null; result: Record<string, unknown>; payload: unknown };

const read = async (db: Executor, key: string): Promise<(OpRow & { createdAt: Date }) | undefined> => {
  const row = await db.selectFrom("card_ops").select(["status", "stripe_id", "result", "payload", "created_at"]).where("op_key", "=", key).executeTakeFirst();
  return row ? { status: row.status, stripeId: row.stripe_id, result: (row.result ?? {}) as Record<string, unknown>, payload: row.payload, createdAt: row.created_at } : undefined;
};

/** Writes the op row once (the first payload wins) and returns it. */
export async function claimOp(db: Executor, op: { key: string; kind: string; ref: string; payload?: unknown }, now: Date): Promise<OpRow & { createdAt: Date }> {
  await db
    .insertInto("card_ops")
    .values({ op_key: op.key, kind: op.kind, ref_id: op.ref, status: "pending", stripe_id: null, result: null, payload: op.payload === undefined ? null : JSON.stringify(op.payload), created_at: now, done_at: null })
    .onConflict((oc) => oc.column("op_key").doNothing())
    .execute();
  return (await read(db, op.key))!;
}

/** Records the answer (only on a pending row: a second copy's answer never overwrites the first). */
export async function recordOp(db: Executor, key: string, answer: OpAnswer | null, now: Date): Promise<OpRow> {
  await db
    .updateTable("card_ops")
    .set({ status: answer?.ok ? "done" : "declined", stripe_id: answer?.id ?? null, result: JSON.stringify(answer?.result ?? {}), done_at: now })
    .where("op_key", "=", key)
    .where("status", "=", "pending")
    .execute();
  return (await read(db, key))!;
}

/**
 * Fable security H1 (contract.json#cardPayments.transferRefused): a driver transfer Stripe refused (HTTP 400) is NOT
 * final. The op stays pending (the claim stays, so no second transfer is planned beside it), its refusals count goes
 * up, ONE card alert is raised, and this error is thrown so the card job backs off (card_job_failures). Stripe keeps the
 * refusal on its idempotency key, so the next try sends a NEW key: <op_key>:r<refusals> (opKeyFor).
 */
export class TransferRefused extends Error {
  constructor(key: string, readonly refusals: number) {
    super(`card transfer ${key} refused by Stripe (${refusals})`);
    this.name = "TransferRefused";
  }
}
/** The Stripe idempotency key of an op's next send: op_key, then op_key:r1, :r2 … after each refusal (transfers only). */
export const opKeyFor = (key: string, refusals: number | null | undefined): string => (refusals ? `${key}:r${refusals}` : key);
export type RefusalRetry = { alert: { driverId?: string | null; zoneId?: string | null; title: string } };

/** Closes the transfer_refused alert of an op (sent on a retry, or closed by an admin). */
export async function solveRefusedAlert(db: Executor, key: string, by: string, now: Date): Promise<void> {
  await db.updateTable("card_alerts").set({ solved_at: now, solved_by: by }).where("alert_key", "=", `transfer_refused:${key}`).where("solved_at", "is", null).execute();
}

/** A send in progress holds the row this long (a run that died mid-call leaves it to the next run after this). */
export const LEASE_MS = 5 * 60 * 1000;
/** Another run is sending this op right now (its lease is live): the item is tried again later (back-off). */
export class OpBusy extends Error {
  constructor(key: string) {
    super(`card op ${key} is being sent by another run`);
    this.name = "OpBusy";
  }
}

/**
 * One Stripe money call through the outbox. `send` makes the call with idempotency key op.key and the STORED payload
 * (Fable 2 B1: the first payload written wins, so a repeated run sends exactly the same amount under the same key and
 * can never send a different amount with it); `find` asks Stripe whether it was already made (used only for a row older
 * than RECHECK_AFTER_MS). A refused card is `declined`; any other error leaves the row pending and is thrown (the next
 * run tries again with the same key). The send holds a lease (lease_until) so two runs never send one op at once.
 */
export async function stripeOnce<P = unknown>(
  db: Db,
  op: { key: string; kind: string; ref: string; payload?: P },
  now: Date,
  send: (payload: P, stripeKey: string) => Promise<OpAnswer>,
  find: () => Promise<OpAnswer | null>,
  retryRefused?: RefusalRetry,
): Promise<OpRow> {
  const row = await claimOp(db, op, now);
  if (row.status !== "pending") return row;
  const leased = await db
    .updateTable("card_ops")
    .set({ lease_until: new Date(now.getTime() + LEASE_MS) })
    .where("op_key", "=", op.key)
    .where("status", "=", "pending")
    .where((eb) => eb.or([eb("lease_until", "is", null), eb("lease_until", "<=", now)]))
    .returning(["payload", "refusals"])
    .executeTakeFirst();
  if (!leased) {
    const again = (await read(db, op.key))!;
    if (again.status !== "pending") return again;
    throw new OpBusy(op.key);
  }
  // As they stand under the lease, never the copy read before it: another run may have planned the op again in between.
  const payload = (leased.payload ?? op.payload) as P;
  const refusals = retryRefused ? Number(leased.refusals ?? 0) : 0;
  try {
    if (now.getTime() - row.createdAt.getTime() > RECHECK_AFTER_MS) {
      const found = await find();
      if (found) return await recordOp(db, op.key, found, now);
    }
    let answer: OpAnswer;
    try {
      answer = await send(payload, opKeyFor(op.key, refusals));
    } catch (e) {
      if (retryRefused && e instanceof StripeRefused) {
        // Fable security H1: a refused transfer waits for the back-off and is tried again with a new key (see TransferRefused).
        await db.updateTable("card_ops").set({ refusals: refusals + 1 }).where("op_key", "=", op.key).where("status", "=", "pending").execute();
        await alertOnce(db, `transfer_refused:${op.key}`, { driverId: retryRefused.alert.driverId ?? null, zoneId: retryRefused.alert.zoneId ?? null, title: retryRefused.alert.title, detail: `${op.key}: ${e.message}`.slice(0, 500) }, now);
        throw new TransferRefused(op.key, refusals + 1);
      }
      // Fable 2 (SHOULD): a 400 Stripe gives to the request (StripeRefused) is a refusal, never an outage to retry.
      if (!(e instanceof CardDeclined) && !(e instanceof StripeRefused)) throw e;
      return await recordOp(db, op.key, null, now);
    }
    const recorded = await recordOp(db, op.key, answer, now);
    // Fable re-check: a refused transfer that went through on a retry closes its transfer_refused alert.
    if (retryRefused && refusals > 0 && recorded.status === "done") await solveRefusedAlert(db, op.key, "card_job", now);
    return recorded;
  } finally {
    await db.updateTable("card_ops").set({ lease_until: null }).where("op_key", "=", op.key).execute().catch(() => undefined);
  }
}

/** The amount an op was planned with (its stored payload), or null when the op does not exist. */
export async function plannedOp(db: Executor, key: string): Promise<(OpRow & { amountMinor: number | null }) | null> {
  const row = await read(db, key);
  if (!row) return null;
  const amount = (row.payload as { amountMinor?: unknown } | null)?.amountMinor;
  return { ...row, amountMinor: typeof amount === "number" ? amount : null };
}

/**
 * Back-off of the card job (Fable GO note 2): an item that keeps failing (a Stripe outage for one trip, a bad row) is
 * tried again after 1 min, 2, 4 … at most 6 h, and raises ONE payment_failed alert after ALERT_AFTER_TRIES. While it
 * waits it is left out of the job's candidate queries (notBackedOff), so it never blocks the oldest-50 queue.
 */
export const BACKOFF_FIRST_MS = 60_000;
export const BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;
export const ALERT_AFTER_TRIES = 8;
const STUCK_AGAIN_MS = 24 * 60 * 60 * 1000;

export async function noteFailure(db: Db, ref: string, error: unknown, now: Date): Promise<number> {
  const message = String((error as Error)?.message ?? error).slice(0, 200);
  const row = await db
    .insertInto("card_job_failures")
    .values({ ref_id: ref, tries: 1, next_try_at: new Date(now.getTime() + BACKOFF_FIRST_MS), last_error: message, updated_at: now })
    .onConflict((oc) =>
      oc.column("ref_id").doUpdateSet({
        tries: sql`card_job_failures.tries + 1`,
        next_try_at: sql`${now}::timestamptz + make_interval(secs => least(${BACKOFF_MAX_MS / 1000}, ${BACKOFF_FIRST_MS / 1000} * power(2, card_job_failures.tries)))`,
        last_error: message,
        updated_at: now,
      }),
    )
    .returning("tries")
    .executeTakeFirstOrThrow();
  if (row.tries >= ALERT_AFTER_TRIES) {
    const key = `card_job_stuck:${ref}`;
    // The alert stays open until the step works (noteSuccess closes it). Closed by an admin while it still fails: open again
    // after 24 hours. Closed by the job and failing again: open again at once.
    await db.updateTable("card_alerts").set({ solved_at: null, solved_by: null, created_at: now, detail: `${ref}: ${message}` }).where("alert_key", "=", key).where("solved_at", "is not", null)
      .where((eb) => eb.or([eb("solved_by", "=", "card_job"), eb("solved_at", "<=", new Date(now.getTime() - STUCK_AGAIN_MS))])).execute();
    await alertOnce(db, key, { title: "A card payment step keeps failing", detail: `${ref}: ${message}` }, now);
  }
  return row.tries;
}

export async function noteSuccess(db: Db, ref: string, now: Date): Promise<void> {
  const gone = await db.deleteFrom("card_job_failures").where("ref_id", "=", ref).returning("tries").executeTakeFirst();
  if (gone && gone.tries >= ALERT_AFTER_TRIES) await db.updateTable("card_alerts").set({ solved_at: now, solved_by: "card_job" }).where("alert_key", "=", `card_job_stuck:${ref}`).where("solved_at", "is", null).execute();
}

/** Query filter: the item is not waiting on its back-off. `ref` is the SQL expression of the item's ref id. */
export const notBackedOff = (ref: RawBuilder<string>, now: Date) => sql<boolean>`not exists (select 1 from card_job_failures f where f.ref_id = ${ref} and f.next_try_at > ${now})`;

/**
 * Fable review 2026-12-14 (NO-GO 1, transfer race): the timer runs the card job's `prepare` with no transaction and no
 * lock, so two server copies could both send card_payout:<payout>. One card job run at a time across every copy: a
 * session-level try advisory lock on one dedicated connection, held for the whole run. A copy that finds it taken runs
 * nothing (returns false). Released in finally, and by Postgres with the connection if that connection dies.
 */
export const CARD_JOB_LOCK = "movera_card_job";

export async function withRunLock(db: Db, name: string, work: () => Promise<void>): Promise<boolean> {
  return db.connection().execute(async (conn) => {
    const got = await sql<{ ok: boolean }>`SELECT pg_try_advisory_lock(hashtext(${name})) AS ok`.execute(conn);
    if (got.rows[0]?.ok !== true) return false;
    try {
      await work();
      return true;
    } finally {
      await sql`SELECT pg_advisory_unlock(hashtext(${name}))`.execute(conn).catch(() => undefined);
    }
  });
}
