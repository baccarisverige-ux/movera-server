import { badRequest } from "../http/errors.js";
import type { ConfigDoc } from "../db/schema.js";

/**
 * JOB 21 TAKES THIS FILE OUT (and its two calls in config/service.ts, and test/config/long_ride_not_built.test.ts).
 * The contract copy has Long ride (0.18.236, contract.json#longRide) but this server has no code for it. The admin offers
 * the setting by the contract version, so measure or on would be stored and published and do nothing. Until job 21's
 * server part is in, both are refused; off, no mode (reads as off) or no longRide at all is taken as before.
 * Checked on an admin's save and publish only: a rewrite by the server itself never fails because of it.
 */
export function refuseLongRide(doc: ConfigDoc, document: unknown): void {
  if (doc !== "driver_app_config") return;
  const mode = (document as { longRide?: { mode?: unknown } | null } | null)?.longRide?.mode;
  if (mode !== undefined && mode !== "off") throw badRequest("Long ride is not on this server yet. Set it to Off to save.", "invalid_document");
}
