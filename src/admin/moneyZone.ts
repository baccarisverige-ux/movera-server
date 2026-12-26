import { adminCoversZone, type Principal } from "../auth/guard.js";
import type { Executor } from "../db/db.js";
import { ApiError } from "../http/errors.js";

/**
 * The zone rule of the admin's money actions, the same as the lists' (listPayouts), tickets' and safety cases': an admin
 * of some zones acts only in them; what has no zone is a Super admin's of all zones.
 */
export function refuseOutsideZone(who: Principal, zone: string | null | undefined, message = "This zone is outside your scope."): void {
  if (who.zones.includes("*") || (zone && adminCoversZone(who, zone))) return;
  throw new ApiError("forbidden", message, { reason: "zone_out_of_scope" });
}

/** The same for a driver (his first zone) before a request is filed; an unknown driver is left to the action's own 404. */
export async function refuseDriverOutsideZone(ex: Executor, who: Principal, driverId: string): Promise<void> {
  const driver = await ex.selectFrom("drivers").select("zone_ids").where("driver_id", "=", driverId).executeTakeFirst();
  if (driver) refuseOutsideZone(who, driver.zone_ids[0]);
}

/** A rider without a place (no trip, no zone) is an admin's of every zone; an unknown rider is left to the action's own 404. */
export async function refuseRiderWithoutPlace(ex: Executor, who: Principal, riderId: string): Promise<void> {
  if (await ex.selectFrom("riders").select("rider_id").where("rider_id", "=", riderId).executeTakeFirst()) refuseOutsideZone(who, null);
}
