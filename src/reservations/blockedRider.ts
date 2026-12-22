import { sql } from "kysely";
import { BOOKED_NOT_STARTED } from "../auth/limitedSession.js";
import { contract } from "../contract/contract.js";
import type { Executor, Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { stopSearch } from "../dispatch/runtime.js";
import { scheduleTimer } from "../jobs/timers.js";
import { noticeLanguage } from "../notifications/noticeLanguage.js";
import { notify } from "../notifications/service.js";
import { RIDER_TRIP_PUSH } from "../notifications/tripPush.js";
import { riderBlocked } from "../riders/moderation.js";
import { applyCommand } from "../trips/commands.js";
import { releaseDriver } from "../trips/ride/money.js";
import { TIMER } from "./timerKinds.js";

/**
 * v0.18.246 (contract.json#riderModeration.limitedSession.bookedRide.cancelledByBlock): a rider who is still blocked when
 * the search for their booked ride would start. The ride is cancelled, also when a driver holds it: no fee, no mark
 * against the driver, who is told at once. A block that ended before changes nothing.
 */
type Lang = "sv" | "fr" | "en";
type Level = "paused" | "blocked";
type Rule = { cancelledByBlock: { texts: Record<Level, Record<Lang, string>> } };
const RULE = (contract as unknown as { riderModeration: { limitedSession: { bookedRide: Rule } } }).riderModeration.limitedSession.bookedRide.cancelledByBlock;
const REASON = "system_rider_blocked";
const KIND = "reservation_rider_blocked";
/** The card job lets an ended ride's hold go within a minute (jobs/cardSweep.ts); the rider's notice waits for it. */
const TELL_AGAIN_MS = 60_000;

const moderationOf = (ex: Executor, riderId: string) =>
  ex.selectFrom("riders").select(["status", "moderation_level", "moderation_until"]).where("rider_id", "=", riderId).executeTakeFirst();

export async function riderIsBlocked(ex: Executor, trip: Pick<TripRow, "rider_id">, now: Date): Promise<boolean> {
  return riderBlocked((await moderationOf(ex, trip.rider_id)) ?? {}, now);
}

/** Not on its way and not over: a driver who has already set off for it finishes the ride. */
export async function bookedNotStarted(ex: Executor, tripId: string): Promise<boolean> {
  return (await ex.selectFrom("trips").select("trip_id").where("trip_id", "=", tripId).where(BOOKED_NOT_STARTED).executeTakeFirst()) !== undefined;
}

/** The caller holds the trip's lock and has cleared its timers. */
export async function cancelForBlockedRider(trx: Trx, trip: TripRow, now: Date): Promise<void> {
  const level: Level = (await moderationOf(trx, trip.rider_id))?.moderation_level === "paused" ? "paused" : "blocked";
  const cancelled = await applyCommand(trx, trip, {
    command: "system_cancel",
    actor: "system",
    now,
    set: {
      cancellation: JSON.stringify({ actor: "system", reasonCode: REASON, at: now.toISOString(), fee: null }),
      ended_by_command: "system_cancel",
      ended_at: now,
      driver_adjustments_minor: 0,
      search_step: null,
    },
  });
  await stopSearch(trx, cancelled, now);
  await releaseDriver(trx, trip.driver_id, now);
  await tellBlockedRider(trx, cancelled, level, now);
}

/** Is card money still held for this ride? A hold past its end holds nothing. */
async function moneyHeld(ex: Executor, trip: Pick<TripRow, "trip_id" | "card_state" | "hold_expires_at">, now: Date): Promise<boolean> {
  if (trip.card_state === "held" && (trip.hold_expires_at === null || trip.hold_expires_at > now)) return true;
  const extra = await ex.selectFrom("trip_card_holds").select(sql.lit(1).as("one")).where("trip_id", "=", trip.trip_id).where("status", "in", ["held", "to_release"]).where("hold_expires_at", ">", now).executeTakeFirst();
  return extra !== undefined;
}

/** "You pay nothing for it" is said when it is true: with the cancel, or as soon as the card job has let the hold go. */
export async function tellBlockedRider(trx: Trx, trip: TripRow, level: Level, now: Date): Promise<void> {
  if (await moneyHeld(trx, trip, now)) {
    await scheduleTimer(trx, { kind: TIMER.blockedTell, refId: trip.trip_id, dueAt: new Date(now.getTime() + TELL_AGAIN_MS), payload: { level } });
    return;
  }
  const lang: Lang = await noticeLanguage(trx, { actor: "rider", id: trip.rider_id }, trip.zone_id);
  const zone = await trx.selectFrom("zones").select("time_zone").where("zone_id", "=", trip.zone_id).executeTakeFirst();
  const timeZone = zone?.time_zone ?? "Europe/Stockholm";
  const part = (locale: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, { timeZone, ...options }).format(trip.scheduled_at!);
  const date = part(lang === "en" ? "en-GB" : lang, { day: "numeric", month: "long" });
  const time = part("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  await notify(trx, {
    audience: "rider",
    subjectId: trip.rider_id,
    kind: KIND,
    title: RIDER_TRIP_PUSH.texts.trip_cancelled.title[lang],
    body: RULE.texts[level][lang].replace("{date}", date).replace("{time}", time),
    deepLink: `movera://trips/${trip.trip_id}`,
    tripId: trip.trip_id,
    data: { tripId: trip.trip_id },
    // Push only: the notification list is closed while blocked.
    bell: false,
  }, now);
}
