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

/**
 * Fable money check 2026-12-29 fault 11 (contract.json#debtModel.feeRoom): a percent cancel rule is saved only
 * with a maximum, so the wallet floor (debtFloor.ts) always has room for the largest fee the settings can produce.
 */
export function refusePercentWithoutMax(doc: ConfigDoc, document: unknown): void {
  if (doc !== "rider_app_config") return;
  const fees = (document as { cancelFees?: { live?: Record<string, unknown>; reservation?: Record<string, unknown> } | null } | null)?.cancelFees;
  for (const rule of [...Object.values(fees?.live ?? {}), ...Object.values(fees?.reservation ?? {})]) {
    const r = rule as { type?: unknown; max?: { amountMinor?: unknown } | null } | null;
    if (r?.type === "percent" && !(typeof r.max?.amountMinor === "number" && r.max.amountMinor > 0)) throw badRequest("A percent cancel fee needs a maximum.", "fee_max_required");
  }
}
