import { sql } from "kysely";
import type { Db, Executor } from "../db/db.js";
import { alertOnce } from "./cardEvents.js";
import { claimOp, LEASE_MS, noteFailure, noteSuccess, OpBusy, recordOp, stripeOnce, TransferRefused } from "./cardOps.js";
import { cardFlows } from "./rideCard.js";
import type { PayoutSchedule, StripeCardApi } from "./stripe.js";
import { noBankHoldSql, runningBankHold } from "./bankChange.js";
import "./cardSchema.js";

/**
 * Fable step 2b (contract.json#payoutHold.bankChange.stripePayouts, v0.18.226). The bank change pause stops Movera's
 * transfers, but money already in the driver's Stripe balance would still be paid out by Stripe on the account's own
 * schedule (daily by default), i.e. to the NEW bank. So while a bank change pause runs, the Connect account's payout
 * schedule is MANUAL, and afterwards it is set back to the schedule it had before (read from Stripe, remembered, never
 * assumed). Two card_ops outbox rows per pause (no migration):
 *   payout_pause:<account>:<hold>    written in the bank event's transaction; sent after commit: schedule = manual;
 *                                    before that, the schedule is read and stored on the row (payload.before).
 *   payout_restore:<account>:<hold>  written once no bank hold runs for the driver (pause ended or released early);
 *                                    sends payload.before back.
 * A pause is "open" until its restore is done; a second change during an open pause writes nothing new (the pause just
 * lasts longer, the original schedule is kept). While a hold runs the account is on manual WHATEVER was sent before: a new
 * hold that finds a restore not finished (answer lost, refused, backed off) ends it and sends manual again, with the
 * original carried over, never read again. Every send: no transaction open, the op's lease held (cardOps.ts).
 * A refusal (HTTP 400) stays pending and is tried again with a new key (one transfer_refused alert); an outage backs
 * off (card_job_failures) and raises ONE payout_schedule alert after SCHEDULE_ALERT_AFTER tries. Never dropped.
 * The setting 0 (no pause) and the admin's manual hold never touch the schedule.
 */
export const PAUSE_PREFIX = "payout_pause:";
export const RESTORE_PREFIX = "payout_restore:";
export const SCHEDULE_KIND = "payout_schedule";
export const SCHEDULE_ALERT_AFTER = 3;
const MANUAL: PayoutSchedule = { interval: "manual" };
const restoreKeyOf = (pauseKey: string) => RESTORE_PREFIX + pauseKey.slice(PAUSE_PREFIX.length);
/** read / before: the original schedule, stored on the pause op before manual is sent (before null = unknown). */
type SchedulePayload = { accountId: string; driverId: string; schedule: PayoutSchedule; read?: boolean; before?: PayoutSchedule | null };

/** The account's pause not restored yet (its restore op is missing or not done), if any. */
async function openPause(ex: Executor, accountId: string) {
  const rows = await sql<{ op_key: string; status: string; result: unknown; payload: unknown; restore_status: string | null }>`
    SELECT p.op_key, p.status, p.result, p.payload, r.status AS restore_status
      FROM card_ops p LEFT JOIN card_ops r ON r.op_key = ${RESTORE_PREFIX} || substr(p.op_key, ${PAUSE_PREFIX.length + 1})
     WHERE p.kind = ${SCHEDULE_KIND} AND starts_with(p.op_key, ${`${PAUSE_PREFIX}${accountId}:`}) AND p.status <> 'declined'
       AND (r.status IS NULL OR r.status <> 'done')
     ORDER BY p.created_at DESC LIMIT 1`.execute(ex);
  return rows.rows[0];
}

/**
 * In one transaction with the driver row locked by the caller (the bank event's, or the card job's): a bank hold runs.
 * Writes the pause op unless a pause of this account is still open (contract: a second change keeps the original schedule).
 * An open pause whose restore was already tried does not count: the account may be on its usual schedule again. That
 * restore is ended for good, and the new pause takes over the ORIGINAL it was to set back.
 */
export async function queuePayoutPause(ex: Executor, accountId: string, driverId: string, holdId: string, now: Date): Promise<void> {
  const key = `${PAUSE_PREFIX}${accountId}:${holdId}`;
  const open = await openPause(ex, accountId);
  const payload: SchedulePayload = { accountId, driverId, schedule: MANUAL };
  if (open) {
    if (open.status !== "done" || open.restore_status !== "pending" || !(await endRestore(ex, restoreKeyOf(open.op_key), key, now))) return;
    const first = open.payload as SchedulePayload;
    Object.assign(payload, { read: true, before: first.read === true ? first.before ?? null : null });
  }
  await claimOp(ex, { key, kind: SCHEDULE_KIND, ref: driverId, payload }, now);
}

/**
 * Ends an unfinished restore, so no try of it can be sent any more. False while a run is sending it (its lease is live):
 * that run looks again right after its answer. Also false when this hold has its own pause already (a run with an older clock).
 */
async function endRestore(ex: Executor, restoreKey: string, newPauseKey: string, now: Date): Promise<boolean> {
  const ended = await sql`
    UPDATE card_ops SET status = 'done', done_at = ${now}, lease_until = NULL, result = ${JSON.stringify({ replacedBy: newPauseKey })}::jsonb
     WHERE op_key = ${restoreKey} AND status = 'pending' AND (lease_until IS NULL OR lease_until <= ${now})
       AND NOT EXISTS (SELECT 1 FROM card_ops n WHERE n.op_key = ${newPauseKey})`.execute(ex);
  if (Number(ended.numAffectedRows ?? 0) === 0) return false;
  await ex.deleteFrom("card_job_failures").where("ref_id", "=", restoreKey).execute();
  await ex.updateTable("card_alerts").set({ solved_at: now, solved_by: "card_job" })
    .where("alert_key", "in", [`${SCHEDULE_KIND}:${restoreKey}`, `transfer_refused:${restoreKey}`, `card_job_stuck:${restoreKey}`]).where("solved_at", "is", null).execute();
  return true;
}

/**
 * The last look before a restore goes out, its lease held: false when a bank hold runs again. The lease is counted again
 * from the database's clock, since a run's `now` can be minutes old: no new pause overtakes a restore on its way.
 */
async function mayRestore(db: Db, key: string, driverId: string, now: Date): Promise<boolean> {
  const mine = await sql`
    UPDATE card_ops SET lease_until = greatest(lease_until, clock_timestamp() + make_interval(secs => ${LEASE_MS / 1000}))
     WHERE op_key = ${key} AND status = 'pending' AND ${noBankHoldSql(sql.lit(driverId), now)}`.execute(db);
  return Number(mine.numAffectedRows ?? 0) > 0;
}

const backedOff = async (db: Db, key: string, now: Date) =>
  (await db.selectFrom("card_job_failures").select("ref_id").where("ref_id", "=", key).where("next_try_at", ">", now).executeTakeFirst()) !== undefined;

/** A failed step of an op: back-off on the op key, one alert after SCHEDULE_ALERT_AFTER tries (or at once on a refusal). */
async function failed(db: Db, op: { key: string; ref: string }, error: unknown, now: Date): Promise<void> {
  if (error instanceof OpBusy) return;
  const pause = op.key.startsWith(PAUSE_PREFIX);
  const tries = await noteFailure(db, op.key, error, now);
  if (tries >= SCHEDULE_ALERT_AFTER || error instanceof TransferRefused) {
    await alertOnce(db, `${SCHEDULE_KIND}:${op.key}`, {
      driverId: op.ref,
      title: pause ? "A driver's Stripe payouts could not be held during a bank change pause" : "A driver's Stripe payout schedule could not be set back after a bank change pause",
      detail: `${op.key}: ${String((error as Error)?.message ?? error)}`.slice(0, 500),
    }, now);
  }
  console.warn(JSON.stringify({ msg: "bank change: payout schedule call failed; tried again later", op: op.key, tries }));
}

/**
 * Fable 2b fix F1: the ORIGINAL schedule is read (the account GET) and written to the pause op's own row in one short
 * statement BEFORE manual is ever sent. The first stored read wins (a later read, e.g. a retry after manual already
 * reached Stripe, never overwrites it). Since a send needs a stored read, the first stored read always happened before
 * any manual was sent, so it is the original. before null = unknown (parsePayoutSchedule): restored never, alerted.
 */
async function storeOriginal(db: Db, card: StripeCardApi, key: string, accountId: string): Promise<void> {
  const row = await db.selectFrom("card_ops").select("payload").where("op_key", "=", key).executeTakeFirst();
  if ((row?.payload as SchedulePayload | null)?.read === true) return;
  const { payoutSchedule } = await card.account(accountId);
  const add = JSON.stringify({ read: true, before: payoutSchedule });
  await sql`UPDATE card_ops SET payload = coalesce(payload, '{}'::jsonb) || ${add}::jsonb
             WHERE op_key = ${key} AND status = 'pending' AND NOT (coalesce(payload, '{}'::jsonb) ? 'read')`.execute(db);
}

/** One send through the outbox (no transaction open). Errors are recorded for the back-off, never thrown. */
async function sendSchedule(db: Db, card: StripeCardApi, op: { key: string; ref: string; payload: SchedulePayload }, now: Date): Promise<boolean> {
  if (await backedOff(db, op.key, now)) return false;
  const pause = op.key.startsWith(PAUSE_PREFIX);
  try {
    if (pause) await storeOriginal(db, card, op.key, op.payload.accountId);
    const row = await stripeOnce<SchedulePayload>(
      db,
      { key: op.key, kind: SCHEDULE_KIND, ref: op.ref, payload: op.payload },
      now,
      async (p, stripeKey) => {
        // The stored row's payload: a pause is never sent before its original is stored.
        if (pause && p.read !== true) throw new Error(`payout pause ${op.key}: the original schedule is not stored yet`);
        if (!pause && !(await mayRestore(db, op.key, op.ref, now))) throw new OpBusy(op.key);
        await card.setPayoutSchedule({ accountId: p.accountId, schedule: p.schedule, idempotencyKey: stripeKey });
        return { id: p.accountId, ok: true, result: {} };
      },
      async () => null,
      { alert: { driverId: op.ref, title: pause ? "Stripe refused to hold a driver's payouts (bank change)" : "Stripe refused to set a driver's payout schedule back (bank change)" } },
    );
    await noteSuccess(db, op.key, now);
    await db.updateTable("card_alerts").set({ solved_at: now, solved_by: "card_job" }).where("alert_key", "=", `${SCHEDULE_KIND}:${op.key}`).where("solved_at", "is", null).execute();
    return row.status === "done";
  } catch (error) {
    await failed(db, op, error, now);
    return false;
  }
}

/**
 * The card job part (and the webhook / admin release, right after their commit). For the given driver, or every driver:
 *   1. a running bank hold whose account has no open pause, or one whose restore was tried already, gets a new one;
 *   2. pending pauses: the original schedule is stored, then manual is sent;
 *   3. sent pauses with no bank hold running any more are set back to the stored original; a change that arrived
 *      meanwhile gets its manual right after that answer, not a minute later.
 * Without Stripe card flows it does nothing. Never throws.
 */
export async function runPayoutSchedules(db: Db, now: Date, driverId?: string): Promise<number> {
  const card = cardFlows();
  if (!card) return 0;
  let sent = 0;
  // 1. running holds without an open pause (one short transaction per driver, the driver row locked as the webhook does).
  const running = await sql<{ driver_id: string; account_id: string }>`
    SELECT DISTINCT h.driver_id, a.account_id
      FROM driver_bank_holds h JOIN driver_payout_accounts a ON a.driver_id = h.driver_id
     WHERE h.released_at IS NULL AND h.until > ${now} ${driverId ? sql`AND h.driver_id = ${driverId}` : sql``}
     ORDER BY h.driver_id LIMIT 200`.execute(db);
  for (const r of running.rows) {
    await pauseIfHeld(db, r.account_id, r.driver_id, now);
  }
  // 2 + 3. every pause not restored yet.
  const open = await sql<{ op_key: string; ref_id: string; status: string; payload: unknown }>`
    SELECT p.op_key, p.ref_id, p.status, p.payload
      FROM card_ops p LEFT JOIN card_ops r ON r.op_key = ${RESTORE_PREFIX} || substr(p.op_key, ${PAUSE_PREFIX.length + 1})
     WHERE p.kind = ${SCHEDULE_KIND} AND starts_with(p.op_key, ${PAUSE_PREFIX}) AND p.status <> 'declined'
       AND (r.status IS NULL OR r.status <> 'done') ${driverId ? sql`AND p.ref_id = ${driverId}` : sql``}
     ORDER BY p.created_at LIMIT 200`.execute(db);
  for (const p of open.rows) {
    const payload = p.payload as SchedulePayload;
    if (p.status === "pending") {
      if (await sendSchedule(db, card, { key: p.op_key, ref: p.ref_id, payload }, now)) sent++;
      continue;
    }
    if (await runningBankHold(db, p.ref_id, now)) continue;
    const before = payload.read === true ? payload.before ?? null : null;
    const key = restoreKeyOf(p.op_key);
    if (!before || before.interval === "manual") {
      // Fable 2b fix F2: the account was on manual payouts already, or its schedule was not one we can set back exactly
      // (unknown): it is left as it is, never guessed. Done, with one alert so someone checks the account in Stripe.
      await claimOp(db, { key, kind: SCHEDULE_KIND, ref: p.ref_id, payload: { accountId: payload.accountId, driverId: payload.driverId, schedule: MANUAL } }, now);
      await recordOp(db, key, { id: payload.accountId, ok: true, result: { skipped: before ? "manual_before" : "unknown_before" } }, now);
      await alertOnce(db, `${SCHEDULE_KIND}:${key}`, { driverId: p.ref_id, title: "A driver's Stripe payouts stay manual after a bank change pause", detail: `${payload.accountId}: the schedule before the pause was ${before ? "manual" : "not one the server can set back"}; check it in Stripe` }, now);
      continue;
    }
    if (await sendSchedule(db, card, { key, ref: p.ref_id, payload: { accountId: payload.accountId, driverId: payload.driverId, schedule: before } }, now)) sent++;
    const again = await pauseIfHeld(db, payload.accountId, p.ref_id, now);
    if (again && (await sendSchedule(db, card, again, now))) sent++;
  }
  return sent;
}

/** One short transaction, the driver row locked as the webhook does: a running hold gets its pause. Gives the one still to send. */
async function pauseIfHeld(db: Db, accountId: string, driverId: string, now: Date): Promise<{ key: string; ref: string; payload: SchedulePayload } | null> {
  return db.transaction().execute(async (trx) => {
    await trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", driverId).forUpdate().executeTakeFirst();
    const hold = await runningBankHold(trx, driverId, now);
    if (!hold) return null;
    await queuePayoutPause(trx, accountId, driverId, String(hold.hold_id), now);
    const open = await openPause(trx, accountId);
    return open?.status === "pending" ? { key: open.op_key, ref: driverId, payload: open.payload as SchedulePayload } : null;
  });
}

/**
 * Driver.stripePayouts (admin view): only while Stripe's own payouts are not on their usual schedule because of a pause.
 * "manual" only when Stripe confirmed it and no restore was tried since.
 */
export async function stripePayoutsViews(ex: Executor, driverIds: string[], now: Date): Promise<Map<string, { stripePayouts: { state: "pausing" | "manual" | "restoring" } }>> {
  const out = new Map<string, { stripePayouts: { state: "pausing" | "manual" | "restoring" } }>();
  if (driverIds.length === 0) return out;
  const rows = await sql<{ ref_id: string; status: string; restore_status: string | null; running: boolean }>`
    SELECT DISTINCT ON (p.ref_id) p.ref_id, p.status, r.status AS restore_status,
           EXISTS (SELECT 1 FROM driver_bank_holds h WHERE h.driver_id = p.ref_id AND h.released_at IS NULL AND h.until > ${now}) AS running
      FROM card_ops p LEFT JOIN card_ops r ON r.op_key = ${RESTORE_PREFIX} || substr(p.op_key, ${PAUSE_PREFIX.length + 1})
     WHERE p.kind = ${SCHEDULE_KIND} AND starts_with(p.op_key, ${PAUSE_PREFIX}) AND p.status <> 'declined'
       AND (r.status IS NULL OR r.status <> 'done') AND p.ref_id IN (${sql.join(driverIds)})
     ORDER BY p.ref_id, p.created_at DESC`.execute(ex);
  for (const r of rows.rows) out.set(r.ref_id, { stripePayouts: { state: r.status === "pending" || (r.running && r.restore_status !== null) ? "pausing" : r.running ? "manual" : "restoring" } });
  return out;
}
