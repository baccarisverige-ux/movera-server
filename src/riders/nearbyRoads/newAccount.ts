import type { Executor } from "../../db/db.js";

/**
 * Map cars on roads, the sweep budget (limits.ts): a "new" rider account is younger than `hours` and has no completed
 * trip; it gets the lower budget of distinct map cells. Asked only when an account is over that lower budget.
 */
export async function riderIsNew(ex: Executor, riderId: string, hours: number, now: Date): Promise<boolean> {
  if (hours <= 0) return false;
  const rider = await ex.selectFrom("riders").select("created_at").where("rider_id", "=", riderId).executeTakeFirst();
  if (rider === undefined) return true;
  if (now.getTime() - rider.created_at.getTime() >= hours * 3_600_000) return false;
  const done = await ex.selectFrom("trips").select("trip_id").where("rider_id", "=", riderId).where("status", "=", "completed").limit(1).executeTakeFirst();
  return done === undefined;
}
