import { sql } from "kysely";
import type { Principal } from "../auth/guard.js";
import type { Executor } from "../db/db.js";
import { longRideOf } from "../trips/longRideState.js";
import { cursorOf, readCursor, zonesOf } from "./lists.js";

/** GET /admin/long-rides (contract.json#longRide.admin.list): the rides counted (measure) or asked (on), newest first. */
export type LongRidesQuery = { cursor?: string; limit: number; zoneId?: string; from?: string; to?: string; mode?: "measure" | "on" };
const at = sql<string>`long_ride->>'askedAt'`;
const iso = (v: string) => new Date(v).toISOString();
const PAID = new Set(["captured", "partially_refunded", "refunded"]);

export async function listLongRides(ex: Executor, who: Principal, input: LongRidesQuery) {
  let q = ex.selectFrom("trips").where("long_ride", "is not", null);
  const zones = zonesOf(who);
  if (zones) q = q.where("zone_id", "in", zones.length ? zones : ["-"]);
  if (input.zoneId) q = q.where("zone_id", "=", input.zoneId);
  // Both ends count (dueAt >= from and <= to); a missing one = no limit on that side.
  // Stored as RFC 3339 UTC with milliseconds, so the text order is the time order.
  if (input.from) q = q.where(at, ">=", iso(input.from));
  if (input.to) q = q.where(at, "<=", iso(input.to));
  if (input.mode) q = q.where(sql<string>`long_ride->>'mode'`, "=", input.mode);
  const total = Number((await q.select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirstOrThrow()).n);
  if (input.cursor) {
    const c = readCursor(input.cursor);
    q = q.where(sql<boolean>`(long_ride->>'askedAt', trip_id) < (${c.at.toISOString()}, ${c.id})`);
  }
  const rows = await q.select(["trip_id", "zone_id", "currency", "long_ride", "left_route_at", "ended_at", "payment_status", "fare_minor"]).orderBy(at, "desc").orderBy("trip_id", "desc").limit(input.limit + 1).execute();
  const page = rows.slice(0, input.limit);
  const last = page[page.length - 1];
  const items = page.map((r) => {
    const s = longRideOf(r)!;
    const m = (amountMinor: number) => ({ amountMinor, currency: r.currency });
    return {
      tripId: r.trip_id, zoneId: r.zone_id, mode: s.mode, dueAt: s.askedAt, reasons: s.reasons,
      ...(s.extraSeconds !== undefined ? { extraMinutes: Math.round(s.extraSeconds / 6) / 10 } : {}),
      ...(s.extraMeters !== undefined ? { extraKm: Math.round(s.extraMeters / 100) / 10 } : {}),
      driverLeftRoute: r.left_route_at !== null, agreedPrice: m(s.agreedMinor), maxPrice: m(s.maxMinor),
      ...(s.state ? { state: s.state } : {}), ...(s.answeredAt ? { answeredAt: s.answeredAt } : {}),
      ...(r.ended_at !== null && PAID.has(r.payment_status ?? "") ? { finalPrice: m(Number(r.fare_minor)) } : {}),
    };
  });
  return { items, nextCursor: rows.length > input.limit && last ? cursorOf(new Date(longRideOf(last)!.askedAt), last.trip_id) : null, total };
}
