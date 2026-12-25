import { shareLastViewMinutes, shareStopAddressOn } from "../config/shareTrip.js";
import { liveDocument } from "../config/service.js";
import type { Db, Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { STALE_AFTER_SECONDS } from "../drivers/service.js";
import { scheduleTimer, type TimerHandler } from "../jobs/timers.js";
import { PlacesUnavailable, type Places } from "../maps/places.js";
import { countryLanguage } from "../notifications/noticeLanguage.js";
import { endedBeforeDropoff } from "../trips/ride/settings.js";

/**
 * "The ride stopped here" (contract.json#shareTrip.ridePage.stopped; owner 2026-12-26 "No only stopped and finished").
 * Called in the ending transaction by exactly the three ends that can stop a ride early with the rider in the car: the
 * rider's end_early, the driver's complete and the driver's cancel on the way. An end by staff or the system never calls it.
 */
export const SHARE_STOP_ADDRESS = "share_stop_address";

export async function markSharesStopped(trx: Trx, trip: TripRow, now: Date): Promise<void> {
  const links = await trx.selectFrom("trip_shares").select("share_id").where("trip_id", "=", trip.trip_id).where("shows_route", "=", true).where("revoked_at", "is", null).where("expires_at", ">", now).execute();
  if (links.length === 0) return;
  const document = (await liveDocument<Record<string, unknown>>(trx, "rider_app_config", trip.zone_id))?.document;
  if (shareLastViewMinutes(document) === 0 || !(await endedBeforeDropoff(trx, trip, now)).early) return;
  const fix = trip.driver_id ? await trx.selectFrom("driver_locations").select(["measured_at", "received_at"]).where("driver_id", "=", trip.driver_id).executeTakeFirst() : undefined;
  const known = fix !== undefined && now.getTime() - fix.received_at.getTime() <= STALE_AFTER_SECONDS * 1000;
  await trx.updateTable("trip_shares").set({ stopped_at: now, stop_fix_at: known ? fix.measured_at : null }).where("share_id", "in", links.map((l) => l.share_id)).execute();
  if (known && shareStopAddressOn(document)) await scheduleTimer(trx, { kind: SHARE_STOP_ADDRESS, refId: trip.trip_id, dueAt: now });
}

/** contract.json#shareTrip.ridePage.stopAddress: asked once, after the end, outside any transaction. No answer = no address. */
export function shareStopAddressHandler(places: Places): TimerHandler {
  const handler: TimerHandler = async (trx, timer) => {
    const address = (timer.prepared as { address: string | null } | undefined)?.address ?? null;
    if (address !== null) await trx.updateTable("trip_shares").set({ stop_address: address.slice(0, 300) }).where("trip_id", "=", timer.refId).where("stopped_at", "is not", null).where("revoked_at", "is", null).execute();
  };
  handler.prepare = async (db: Db, timer) => {
    const row = await db
      .selectFrom("trip_shares as s")
      .innerJoin("trip_locations as l", (j) => j.onRef("l.trip_id", "=", "s.trip_id").onRef("l.measured_at", "=", "s.stop_fix_at"))
      .innerJoin("zones as z", "z.zone_id", "s.zone_id")
      .select(["l.lat", "l.lng", "s.zone_id", "z.country"])
      .where("s.trip_id", "=", timer.refId)
      .where("s.revoked_at", "is", null)
      .limit(1)
      .executeTakeFirst();
    if (row === undefined || !shareStopAddressOn((await liveDocument<Record<string, unknown>>(db, "rider_app_config", row.zone_id))?.document)) return { address: null };
    try {
      return { address: await places.reverse({ lat: row.lat, lng: row.lng, language: countryLanguage(row.country) ?? "en" }) };
    } catch (error) {
      if (error instanceof PlacesUnavailable) return { address: null };
      throw error;
    }
  };
  return handler;
}
