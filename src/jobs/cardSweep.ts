import { cardHealth } from "../payments/cardHealth.js";
import { eraseStripeCustomers } from "../payments/cardErase.js";
import { writeOffErasedDebts } from "../payments/cardDebtWriteOff.js";
import type { Db, Executor } from "../db/db.js";
import { CARD_JOB_LOCK, withRunLock } from "../payments/cardOps.js";
import { releaseHeldShares, transferRunLocked } from "../payments/connect.js";
import { sendBankNotices } from "../payments/bankChange.js";
import { runPayoutSchedules } from "../payments/bankPayoutSchedule.js";
import { sendApprovedFeeRefunds } from "../admin/secondApproval.js";
import { cancelOrphanHolds, cardFlows, cardSweep } from "../payments/rideCard.js";
import { cleaningClaimsJob } from "../cleaning/service.js";
import { rereadStripePayments } from "../payments/stripePaymentReread.js";
import type { TimerHandler } from "./timers.js";
import { rereadPendingRefunds } from "../payments/cardRefundReread.js";

/**
 * v0.18.223 (contract.json#cardPayments): the card job, every minute while this server has Stripe card flows. One run
 * settles ended card trips (capture / release / debt), renews holds about to end, retries card debts that are due and
 * sends the drivers' transfers (payouts.ts weekly rows of drivers with an active Stripe account). Booked only when card
 * flows are on (main.ts), so a server without Stripe has no such row; it books itself again at the end of each run.
 */
export const CARD_SWEEP = "card_sweep";
export const CARD_SWEEP_EVERY_MS = 60_000;
/** Fable security M11: the orphan-hold sweep part runs at most this often (per server copy). */
export const ORPHAN_SWEEP_EVERY_MS = 15 * 60_000;
let lastOrphanSweep: number | null = null;

/**
 * Fable deep audit C1 / H3: all the work is in `prepare`, which the timer runner calls with NO transaction and NO lock;
 * each item there is its own claim → Stripe call → short record transaction (cardOps.ts outbox). The handler itself
 * (inside the timer's transaction) only books the next run, so one item's failure never rolls back another's record.
 */
const handler: TimerHandler = async (trx, timer) => {
  await trx
    .insertInto("timers")
    .values({ kind: CARD_SWEEP, ref_id: "all", due_at: new Date(timer.firedAt.getTime() + CARD_SWEEP_EVERY_MS) })
    .onConflict((conflict) => conflict.columns(["kind", "ref_id"]).doNothing())
    .execute();
};
handler.prepare = async (db, timer) => {
  await cardJobRun(db, timer.firedAt);
  return true;
};
export const cardSweepHandler: TimerHandler = handler;

/**
 * One run of the card job (also what tests call): settle / renew / retry, transfers, held shares, orphan holds.
 * Fable review 2026-12-14 (NO-GO 1, transfer race): the whole run holds the card job's run lock (cardOps.ts
 * withRunLock); a copy that finds it taken skips this run and returns false (the next minute's run tries again).
 */
export async function cardJobRun(db: Db, now: Date): Promise<boolean> {
  const ran = await withRunLock(db, CARD_JOB_LOCK, () => cardJobParts(db, now));
  if (!ran) console.warn(JSON.stringify({ msg: "card job: another copy is running; this run skipped" }));
  return ran;
}

async function cardJobParts(db: Db, now: Date): Promise<void> {
  const parts: Array<[string, () => Promise<unknown>]> = [
    ["sweep", () => cardSweep(db, now)],
    ["transfers", () => transferRunLocked(db, now)],
    ["release", async () => {
      const card = cardFlows();
      return card ? releaseHeldShares(db, card, now) : 0;
    }],
    // Fable security M11: orphan holds are looked for every 15 minutes (a Stripe list call), not every minute.
    ["orphans", async () => {
      if (lastOrphanSweep !== null && now.getTime() >= lastOrphanSweep && now.getTime() - lastOrphanSweep < ORPHAN_SWEEP_EVERY_MS) return 0;
      lastOrphanSweep = now.getTime();
      return cancelOrphanHolds(db, now);
    }],
    // v0.18.259 (contract.json#cleaningClaims.noAnswer / rider): approved claims past answerBy go back to support (never
    // charged), and a cleaning fee bank check the customer left open is ended. Runs with or without Stripe.
    ["cleaningClaims", () => cleaningClaimsJob(db, cardFlows(), now)],
    // v0.18.226 (contract.json#payoutHold.bankChange.notices): bank change SMS / e-mails that failed are tried again (3 tries).
    ["bankNotices", () => sendBankNotices(db, now)],
    // Fable step 2b (contract.json#payoutHold.bankChange.stripePayouts): Stripe's own payouts held / set back.
    ["payoutSchedules", () => runPayoutSchedules(db, now)],
    // v0.18.226 (contract.json#adminApproval): fee refunds a second admin approved, through the outbox (once each).
    ["approvedFeeRefunds", () => sendApprovedFeeRefunds(db, now)],
    // L-FEE-WEBHOOK-ONLY: a fee or driver invoice paid at Stripe whose message never came.
    ["paymentsReread", () => rereadStripePayments(db, now)],
    // L-REFUND-PENDING-TIME: a card refund still not final a day after Stripe took it, its event lost.
    ["refundsReread", () => rereadPendingRefunds(db, now)],
    // Fable security M9: card payments on without the Connect webhook secret = one card alert.
    ["health", () => cardHealth(db, now)],
    // v0.18.230 (contract.json#debtWallet.erasedRider): an erased rider's card debt is written off once its tries are over
    // (or day 14), AFTER Movera credit paid what it could ("sweep" above heals that) and BEFORE the card-data erase.
    ["erasedWriteOff", () => writeOffErasedDebts(db, now)],
    // Fable research M6: erased riders' Stripe customers are deleted (not while a card debt or held ride is open).
    ["erase", () => eraseStripeCustomers(db, now)],
  ];
  // Small find 01:14 (boss): ONE line per round with counts only (never an id, a name or an amount), so a check sees
  // what the job read and did. Only the count fields each part is allowed (CARD_JOB_COUNT_FIELDS); anything else is "ok".
  const counts: Record<string, unknown> = {};
  const failed: string[] = [];
  const started = Date.now();
  for (const [name, run] of parts) {
    try {
      counts[name] = countsOf(name, await run());
    } catch (error) {
      failed.push(name);
      console.warn(JSON.stringify({ msg: "card job: part failed; the next run tries again", part: name, error: (error as Error).message.slice(0, 200) }));
    }
  }
  console.info(JSON.stringify({ msg: "card job: round", ms: Date.now() - started, parts: counts, failed }));
}

/**
 * L and the boss (SMALL-FINDS 12:07, 12:22): "counts only" is held by a list, not by what each part happens to give
 * back. Per part, the count fields it may write: ["count"] = the part returns one number (how many it handled); [] = no
 * counts ("ok"). A field not named here, or a part not in the list, never reaches the line, so a sum of money added to
 * a part's answer later can never land in it.
 */
export const CARD_JOB_COUNT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  sweep: ["settled", "renewed", "retried", "refunded"],
  transfers: ["count"],
  release: ["count"],
  orphans: ["count"],
  cleaningClaims: ["count"],
  bankNotices: ["count"],
  payoutSchedules: ["count"],
  approvedFeeRefunds: ["count"],
  paymentsReread: ["read", "recorded"],
  refundsReread: ["count"],
  health: [],
  erasedWriteOff: ["writtenOff", "alerts"],
  erase: ["count"],
};

/** A part's answer as its allowed counts only (CARD_JOB_COUNT_FIELDS): a number, the named number fields, else "ok". */
export function countsOf(part: string, out: unknown): unknown {
  const allowed = CARD_JOB_COUNT_FIELDS[part] ?? [];
  if (typeof out === "number") return allowed.includes("count") && Number.isFinite(out) ? out : "ok";
  if (typeof out === "object" && out !== null && !Array.isArray(out)) {
    const nums = Object.entries(out).filter(([k, v]) => allowed.includes(k) && typeof v === "number" && Number.isFinite(v));
    if (nums.length > 0) return Object.fromEntries(nums);
  }
  return "ok";
}

export async function ensureCardSweepTimer(ex: Executor, now: Date = new Date()): Promise<void> {
  if (!cardFlows()) return;
  await ex.insertInto("timers").values({ kind: CARD_SWEEP, ref_id: "all", due_at: now }).onConflict((conflict) => conflict.columns(["kind", "ref_id"]).doNothing()).execute();
}

export const cardSweepHandlers: Record<string, TimerHandler> = { [CARD_SWEEP]: cardSweepHandler };
