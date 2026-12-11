import { ApiError } from "../../http/errors.js";
import type { MapCarsSettings } from "./settings.js";

/**
 * Map cars on roads, security (docs/contract-notes/map-cars-roads.md §2): the read limits of GET
 * /rider/nearby-vehicles. In memory per server copy; nothing is written anywhere.
 *  - per session and per client address: a fixed one-minute window, over it 429 rate_limited;
 *  - the sweep budget: the distinct map cells (about 500 m square, sweepCell) one account asks about per minute and
 *    per hour. A rider moves the pickup pin a few times; a scraper tiles the city. A cell already counted is free.
 *    Over the budget the answer is an empty list (never an error, so the limit cannot be probed). Only going over
 *    the HOURLY budget flags the account for the admin: a minute's burst is what a rider on a bus or in a car does.
 */
const M_PER_DEG = 111_320;
export const SWEEP_CELL_METERS = 500;
const SWEEP_LAT = SWEEP_CELL_METERS / M_PER_DEG;

/** The sweep budget's map cell of a point: about 500 m x 500 m at every latitude (the width follows the row's latitude). */
export function sweepCell(p: { lat: number; lng: number }): string {
  const row = Math.floor(p.lat / SWEEP_LAT);
  const cos = Math.max(0.01, Math.cos(((row + 0.5) * SWEEP_LAT * Math.PI) / 180));
  return `${row}:${Math.floor(p.lng / (SWEEP_LAT / cos))}`;
}

class MinuteWindows {
  private readonly windows = new Map<string, { start: number; count: number }>();
  constructor(private readonly windowMs = 60_000) {}

  /** Counts one call; the seconds to wait when `key` is over `limit`, else 0. */
  take(key: string, limit: number, at: number): number {
    if (limit <= 0) return 0;
    if (this.windows.size > 20_000) for (const [k, v] of this.windows) if (at - v.start >= this.windowMs) this.windows.delete(k);
    let w = this.windows.get(key);
    if (w === undefined || at - w.start >= this.windowMs) {
      w = { start: at, count: 0 };
      this.windows.set(key, w);
    }
    if (w.count >= limit) return Math.max(1, Math.ceil((w.start + this.windowMs - at) / 1000));
    w.count += 1;
    return 0;
  }
}

export type SweepFlag = { riderId: string; at: string; cellsMinute: number; cellsHour: number; newAccount: boolean };
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const MAX_FLAGS = 200;

export class NearbyLimits {
  private readonly sessions = new MinuteWindows();
  private readonly addresses = new MinuteWindows();
  /** Per account: the cells asked about in the last hour, with the time each was first asked. */
  private readonly cells = new Map<string, Map<string, number>>();
  private readonly flagged = new Map<string, SweepFlag>();

  /** 429 when the session or the address is over its minute budget. */
  takeCall(sessionId: string, address: string, settings: MapCarsSettings, now: Date): void {
    const at = now.getTime();
    const wait = this.sessions.take(sessionId, settings.perSessionPerMinute, at) || this.addresses.take(address, settings.perAddressPerMinute, at);
    if (wait > 0) throw new ApiError("rate_limited", "Too many requests. Wait a moment and try again.", { reason: "too_many_requests", retryAfterSeconds: wait });
  }

  /**
   * May this account ask about `cell` now? `isNew` is asked only when the answer depends on it (the account is over
   * the new-account budget), so an ordinary rider costs no extra read.
   */
  async allowCell(riderId: string, cell: string, settings: MapCarsSettings, now: Date, isNew: () => Promise<boolean>): Promise<boolean> {
    const at = now.getTime();
    if (this.cells.size > 20_000) for (const [k, seen] of this.cells) if ([...seen.values()].every((t) => at - t >= HOUR_MS)) this.cells.delete(k);
    let seen = this.cells.get(riderId);
    if (seen === undefined) this.cells.set(riderId, (seen = new Map()));
    for (const [k, t] of seen) if (at - t >= HOUR_MS) seen.delete(k);
    if (seen.has(cell)) return true;
    let minute = 0;
    for (const t of seen.values()) if (at - t < MINUTE_MS) minute += 1;
    const hour = seen.size;
    const overMinute = (limit: number): boolean => limit > 0 && minute >= limit;
    const overHour = (limit: number): boolean => limit > 0 && hour >= limit;
    let newAccount = false;
    let refused = overMinute(settings.cellsPerMinute) || overHour(settings.cellsPerHour);
    let hourly = overHour(settings.cellsPerHour);
    if (!refused && (overMinute(settings.newAccountCellsPerMinute) || overHour(settings.newAccountCellsPerHour))) {
      newAccount = await isNew();
      refused = newAccount;
      hourly = newAccount && overHour(settings.newAccountCellsPerHour);
    }
    if (refused) {
      if (hourly) {
        this.flagged.delete(riderId);
        this.flagged.set(riderId, { riderId, at: now.toISOString(), cellsMinute: minute, cellsHour: hour, newAccount });
        if (this.flagged.size > MAX_FLAGS) this.flagged.delete(this.flagged.keys().next().value as string);
      }
      return false;
    }
    seen.set(cell, at);
    return true;
  }

  /** The accounts that went over the sweep budget on this copy, newest last. Never a position or a cell. */
  flags(): SweepFlag[] {
    return [...this.flagged.values()];
  }
}
