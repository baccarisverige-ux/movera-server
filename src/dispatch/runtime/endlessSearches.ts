import type { Db } from "../../db/db.js";
import { scheduleTimer } from "../../jobs/timers.js";
import { END, NO_END, OPEN_STATUSES, liveEndOf } from "./shared.js";

export const ENDLESS_BATCH = 100;

/**
 * Start-up step of the search limit (owner 2026-12-22): the searches of rides "now" that an older version started with no
 * end (end_at NO_END) get a real end, the default limit after their start, and an end timer. One long past it is due at
 * once: the timer worker ends it the normal way (one push, offers taken back, card hold released), so nothing is ended
 * here. In batches, one short transaction per trip with the trip row locked; a trip a command holds right now is left to
 * its own next round, which reads the same end (liveEndOf). Safe to run twice and on several copies: only searches that
 * still have no end are touched. Booked rides never are. Returns how many got an end.
 */
export async function endEndlessSearches(db: Db, now: Date, batch = ENDLESS_BATCH): Promise<number> {
  let after = "";
  let given = 0;
  for (;;) {
    const found = await db.selectFrom("searches").innerJoin("trips", "trips.trip_id", "searches.trip_id").select("trips.trip_id")
      .where("trips.trip_id", ">", after).where("trips.status", "in", OPEN_STATUSES).where("trips.kind", "!=", "scheduled").where("searches.end_at", ">=", NO_END)
      .orderBy("trips.trip_id").limit(batch).execute();
    for (const { trip_id: tripId } of found) {
      given += await db.transaction().execute(async (trx) => {
        const trip = await trx.selectFrom("trips").select("trip_id").where("trip_id", "=", tripId).where("status", "in", OPEN_STATUSES).forNoKeyUpdate().skipLocked().executeTakeFirst();
        if (!trip) return 0;
        const search = await trx.selectFrom("searches").select(["started_at", "end_at"]).where("trip_id", "=", tripId).where("end_at", ">=", NO_END).forUpdate().executeTakeFirst();
        if (!search) return 0;
        const endAt = liveEndOf(search);
        await trx.updateTable("searches").set({ end_at: endAt, updated_at: now }).where("trip_id", "=", tripId).execute();
        await scheduleTimer(trx, { kind: END, refId: tripId, dueAt: endAt, payload: {} });
        return 1;
      });
    }
    if (found.length < batch) return given;
    after = found.at(-1)!.trip_id;
  }
}
