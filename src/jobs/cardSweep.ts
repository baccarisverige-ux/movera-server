import type { Executor } from "../db/db.js";
import { transferRun } from "../payments/connect.js";
import { cancelOrphanHolds, cardFlows, cardSweep } from "../payments/rideCard.js";
import type { TimerHandler } from "./timers.js";

/**
 * v0.18.223 (contract.json#cardPayments): the card job, every minute while this server has Stripe card flows. One run
 * settles ended card trips (capture / release / debt), renews holds about to end, retries card debts that are due and
 * sends the drivers' transfers (payouts.ts weekly rows of drivers with an active Stripe account). Booked only when card
 * flows are on (main.ts), so a server without Stripe has no such row; it books itself again at the end of each run.
 */
export const CARD_SWEEP = "card_sweep";
export const CARD_SWEEP_EVERY_MS = 60_000;

export const cardSweepHandler: TimerHandler = async (trx, timer) => {
  const now = timer.firedAt;
  await cardSweep(trx, now);
  await transferRun(trx, now);
  await cancelOrphanHolds(trx, now);
  await trx
    .insertInto("timers")
    .values({ kind: CARD_SWEEP, ref_id: "all", due_at: new Date(now.getTime() + CARD_SWEEP_EVERY_MS) })
    .onConflict((conflict) => conflict.columns(["kind", "ref_id"]).doNothing())
    .execute();
};

export async function ensureCardSweepTimer(ex: Executor, now: Date = new Date()): Promise<void> {
  if (!cardFlows()) return;
  await ex.insertInto("timers").values({ kind: CARD_SWEEP, ref_id: "all", due_at: now }).onConflict((conflict) => conflict.columns(["kind", "ref_id"]).doNothing()).execute();
}

export const cardSweepHandlers: Record<string, TimerHandler> = { [CARD_SWEEP]: cardSweepHandler };
