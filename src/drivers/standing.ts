import type { Trx } from "../db/db.js";
import type { OfflineReason } from "../db/schema.js";

/**
 * Whether a driver may drive now: his account is active, and his car and his fleet (when he has one) are approved. Read
 * after his row is locked, so a block by the office (which locks it too) either counts here or waits for this
 * transaction. Lock order: trip, then driver. FOR NO KEY UPDATE, as lockTrip: a ride command that has written a row
 * naming the driver (its earnings) holds KEY SHARE on him, and must not meet a block that waits for him with a trip held.
 */
export async function driverStanding(trx: Trx, driverId: string) {
  await trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", driverId).forNoKeyUpdate().executeTakeFirst();
  return trx
    .selectFrom("drivers")
    .leftJoin("vehicles", "vehicles.vehicle_id", "drivers.vehicle_id")
    .leftJoin("fleets", "fleets.fleet_id", "drivers.fleet_id")
    .select(["drivers.driver_id", "drivers.country", "drivers.account_type", "drivers.online_status", "drivers.account_status", "drivers.vehicle_id", "vehicles.status as vehicleStatus", "drivers.fleet_id", "fleets.status as fleetStatus"])
    .where("drivers.driver_id", "=", driverId)
    .executeTakeFirst();
}

/** Which block keeps him from driving, null = he may drive. A driver, car or fleet that cannot be read may not. */
export function standingBlock(d: Awaited<ReturnType<typeof driverStanding>>): OfflineReason | null {
  if (d === undefined || d.account_status !== "active") return "account_status";
  if (d.vehicle_id !== null && d.vehicleStatus !== "approved") return "vehicle_blocked";
  if (d.fleet_id !== null && d.fleetStatus !== "approved") return "fleet_removed";
  return null;
}
