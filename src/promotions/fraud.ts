import { sql } from "kysely";
import type { Executor } from "../db/db.js";

/**
 * v0.18.213 draft (contract.json#promotions.fraud; P7, Fable §6): the server refuses the discount when the rider and the
 * driver of the ride share an account, a phone or a device, and on rides under the promotion's minimum distance
 * (engine.ts amountFor). Rides per rider, max per ride and the budget are required on every promotion (admin.ts) and
 * enforced under a row lock (holds.ts).
 */

export type SharedReason = "shared_phone" | "shared_account" | "shared_device";

/** Why the rider and the driver look like the same person, or null. */
export async function sharedIdentity(ex: Executor, riderId: string, driverId: string): Promise<SharedReason | null> {
  const people = await sql<{ rider_phone: string; driver_phone: string; rider_email: string | null; driver_email: string | null }>`
    SELECT r.phone AS rider_phone, d.phone AS driver_phone, lower(r.email) AS rider_email, lower(d.email) AS driver_email
    FROM riders r, drivers d WHERE r.rider_id = ${riderId} AND d.driver_id = ${driverId}`.execute(ex);
  const p = people.rows[0];
  if (p !== undefined && p.rider_phone === p.driver_phone) return "shared_phone";
  // The same Apple / Google identity signed in to both apps, or the same e-mail on both accounts.
  const link = await sql<{ n: string }>`
    SELECT count(*) AS n FROM auth_provider_links r JOIN auth_provider_links d ON d.provider = r.provider AND d.provider_subject = r.provider_subject
    WHERE r.actor = 'rider' AND r.subject_id = ${riderId} AND d.actor = 'driver' AND d.subject_id = ${driverId}`.execute(ex);
  if (Number(link.rows[0]!.n) > 0) return "shared_account";
  if (p !== undefined && p.rider_email !== null && p.rider_email === p.driver_email) return "shared_account";
  // The same phone (device id the apps send for Face ID sign-in) used by both accounts.
  const device = await sql<{ n: string }>`
    SELECT count(*) AS n FROM biometric_devices r JOIN biometric_devices d ON d.device_id = r.device_id
    WHERE r.actor = 'rider' AND r.subject_id = ${riderId} AND d.actor = 'driver' AND d.subject_id = ${driverId}`.execute(ex);
  if (Number(device.rows[0]!.n) > 0) return "shared_device";
  return null;
}
