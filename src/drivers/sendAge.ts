/**
 * LOC-9 (contract.json#sendAge, v0.18.267 / v0.18.269): the server's own reading of a position's age at sending and width.
 * A module of its own with no imports, so the tap, the live share and the location intake read the same rule without an
 * import loop through drivers/service.ts.
 */

/** sendAge.width: the server's ONE number for a wide position (metres). v0.18.269: accuracy 0 is unknown, which is wide too. */
export const WIDE_METERS = 100;

/** sendAge.server: when the place was heard on the server's clock (received - ageAtSendMs), or null when the app sent no age. */
export const heardAtOf = (fix: { ageAtSendMs?: unknown }, now: Date): Date | null =>
  typeof fix.ageAtSendMs === "number" && Number.isInteger(fix.ageAtSendMs) && fix.ageAtSendMs >= 0 ? new Date(now.getTime() - fix.ageAtSendMs) : null;
