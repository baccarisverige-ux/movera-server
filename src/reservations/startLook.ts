import type { Db } from "../db/db.js";
import { lockTrip } from "../db/tripLog.js";
import { planHolderCheck } from "./service.js";

/**
 * Start-up step (contract.json#bookLater.driver.reminders): one look at every booked ride a driver keeps for later. Its
 * driver may have gone offline or been suspended while an older version ran, whose one check is over: the check the rule
 * asks for is planned (planHolderCheck), and the timer worker does the rest the normal way. One short transaction per ride
 * with its row locked; planned already = nothing. So it is safe to run twice and on several copies. Returns how many rides
 * it looked at; a ride that fails does not stop the others, and the first error is thrown at the end.
 */
export async function lookAtKeptRides(db: Db, now: Date): Promise<number> {
  const rides = await db.selectFrom("trips").select("trip_id").where("kind", "=", "scheduled").where("status", "=", "accepted").where("driver_id", "is not", null).orderBy("trip_id").execute();
  const failed: unknown[] = [];
  for (const { trip_id: tripId } of rides) {
    await db.transaction().execute(async (trx) => planHolderCheck(trx, await lockTrip(trx, tripId), now)).catch((error: unknown) => failed.push(error));
  }
  if (failed.length > 0) throw failed[0];
  return rides.length;
}
