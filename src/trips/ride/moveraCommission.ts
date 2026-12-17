import { debtOf } from "../../rules/commission.js";

/**
 * v0.18.226 P1c (owner 2026-12-16: one Movera fee everywhere — the Trip details page, the per-trip and home waybill,
 * Ride completed): Movera's REAL commission on a paid ride, never net, never negative = fare − debtCollected (the
 * rider's earlier fee, Movera's own) − the driver's trip earnings. Pickup pay, bonuses, pay changes, refunds and Movera's
 * credit are Movera's money to or from him and never taken off it. The ONE rule for TripProjection.moveraCommission and
 * GET /driver/trips/{id}/details summary.moveraCommission.
 */
export function moveraCommissionOf(row: { fare_minor: string | number | null; fare_lines: unknown; driver_earnings_minor?: string | number | null }): number {
  return Math.max(0, Number(row.fare_minor ?? 0) - debtOf(row.fare_lines) - Number(row.driver_earnings_minor ?? 0));
}
