import type { Executor } from "../db/db.js";
import { liveDocument } from "../config/service.js";
import { reservationSettings, type ReservationSettings } from "./plan.js";

/** The zone's numbers for booked rides (DriverAppConfig.reservations). */
export async function settingsFor(ex: Executor, zoneId: string): Promise<ReservationSettings> {
  const live = await liveDocument<{ reservations?: unknown }>(ex, "driver_app_config", zoneId);
  return reservationSettings(live?.document.reservations);
}
