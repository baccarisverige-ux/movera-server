import { highestPrice, type LongRideReason } from "../rules/longRide.js";

/**
 * v0.18.236 (contract.json#longRide): what trips.long_ride holds, and the pure steps on it. No database and no imports
 * from the trip modules, so the projection and the two writers of a trip (commands.ts) can use it.
 */
export type LongRideStateName = "open" | "accepted" | "continued" | "declined" | "ended" | "closed";
export type LongRideState = {
  askId: string;
  /** measure = only counted: no state, shown to nobody but the admin list. */
  mode: "measure" | "on";
  state?: LongRideStateName;
  agreedMinor: number;
  maxMinor: number;
  /** The highest raise over the agreed price when she was asked, in percent; it holds after a later route change too. */
  maxRaisePercent: number;
  askedAt: string;
  answeredAt?: string;
  reasons: LongRideReason[];
  extraSeconds?: number;
  extraMeters?: number;
};
type Row = { long_ride?: unknown; fare_minor: string | number; currency: string; left_route_at?: Date | null };

export const longRideOf = (row: { long_ride?: unknown }): LongRideState | null => (row.long_ride as LongRideState | null | undefined) ?? null;

/** What an accepted limit adds on top of the ride's price now, in minor units (0 without an accept). */
export function longRideRoom(row: { long_ride?: unknown; fare_minor: string | number }): number {
  const s = longRideOf(row);
  return s?.mode === "on" && s.state === "accepted" ? Math.max(0, s.maxMinor - Number(row.fare_minor)) : 0;
}

/** TripProjection.longRide of one viewer, or null: only in mode on; the driver only after an accept and without the reasons (the rider's words follow them); driverLeftRoute admin only. */
export function longRideView(row: Row, viewer: "rider" | "driver" | "admin"): Record<string, unknown> | null {
  const s = longRideOf(row);
  if (s === null || s.mode !== "on") return null;
  const m = (amountMinor: number) => ({ amountMinor, currency: row.currency });
  return forLongRideViewer({ askId: s.askId, state: s.state, agreedPrice: m(s.agreedMinor), maxPrice: m(s.maxMinor), askedAt: s.askedAt, ...(s.answeredAt ? { answeredAt: s.answeredAt } : {}), reasons: s.reasons, driverLeftRoute: row.left_route_at != null }, viewer);
}

/** The stored event holds the admin's view; each stream gets its own (realtime/events.ts). */
export function forLongRideViewer(admin: Record<string, unknown>, viewer: "rider" | "driver" | "admin"): Record<string, unknown> | null {
  if (viewer === "admin") return admin;
  if (viewer === "driver" && admin["state"] !== "accepted") return null;
  const { driverLeftRoute: _d, ...shown } = admin;
  void _d;
  if (viewer === "driver") delete shown["reasons"];
  return shown;
}

/**
 * The state after a write on the trip: a new price while the question is open closes it; after an accept both prices move
 * by the same difference, the limit never above the highest raise (settings.maxRaisePercent); the end of the ride closes an open question (`endedBy` rider_end = the rider ended it).
 * undefined = nothing changes.
 */
export function longRideAfter(row: { long_ride?: unknown; fare_minor: string | number; ended_at: Date | null }, change: { fareMinor?: unknown; end?: "rider_end" | "other" }, now: Date): LongRideState | undefined {
  const s = longRideOf(row);
  if (s === null || s.mode !== "on" || row.ended_at !== null) return undefined;
  if (s.state === "open" && (change.end !== undefined || change.fareMinor !== undefined)) return { ...s, state: change.end === "rider_end" ? "ended" : "closed", answeredAt: now.toISOString() };
  if (s.state === "accepted" && change.end === undefined && change.fareMinor !== undefined) {
    const moved = Number(change.fareMinor) - Number(row.fare_minor);
    if (moved === 0) return undefined;
    const agreedMinor = s.agreedMinor + moved;
    // A cheaper way: the same difference alone could leave the limit far more than the highest raise above the new price.
    return { ...s, agreedMinor, maxMinor: Math.min(s.maxMinor + moved, highestPrice(agreedMinor, s.maxRaisePercent)) };
  }
  return undefined;
}
