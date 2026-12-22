import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import type { Offer } from "./engine.js";

/**
 * v0.18.213 draft: promotion rows of migrations/0166_promotions.sql and how they become engine offers. Plain SQL on purpose: the
 * promotions tables stay out of the shared Kysely Database type until the job is mounted (b2), so this draft touches
 * no shared file.
 */

export type Names = { sv: string; en: string; fr: string };

export type PromotionRow = {
  promotion_id: string;
  country: string;
  zone_ids: string[];
  names: Names;
  texts: Partial<Names>;
  audience: "everyone" | "group" | "picked";
  group_id: string | null;
  picked_rider_ids: string[];
  percent_off: number;
  cap_minor: string;
  min_fare_minor: string;
  category_ids: string[];
  rides_per_rider: number;
  budget_minor: string;
  max_riders: number | null;
  min_distance_meters: number;
  currency: string;
  time_zone: string;
  starts_local: string;
  ends_local: string;
  starts_at: Date;
  ends_at: Date;
  band_colour: string;
  tag_colour: string;
  show_on_home: boolean;
  /** The Home tab card (cards.ts); null on a promotion saved without one. */
  card_id: string | null;
  status: "draft" | "running" | "paused" | "ended";
  paused_reason: "admin" | "budget" | null;
  paid_minor: string;
  held_minor: string;
  version: number;
  created_by: string;
  created_at: Date;
  updated_at: Date;
};

export const promotionOffer = (r: PromotionRow): Offer => ({
  source: "promotion",
  id: r.promotion_id,
  percentOff: r.percent_off,
  capMinor: Number(r.cap_minor),
  minFareMinor: Number(r.min_fare_minor),
  categoryIds: r.category_ids,
  minDistanceMeters: r.min_distance_meters,
  startsAt: r.starts_at,
  endsAt: r.ends_at,
  createdAt: r.created_at,
  roomMinor: Number(r.budget_minor) - Number(r.paid_minor) - Number(r.held_minor),
});


export async function promotionById(ex: Executor, promotionId: string, lock = false): Promise<PromotionRow | null> {
  const r = await sql<PromotionRow>`SELECT * FROM promotions WHERE promotion_id = ${promotionId} ${lock ? sql`FOR UPDATE` : sql``}`.execute(ex);
  return r.rows[0] ?? null;
}

/** Promotions of the country that run at `at` (status running, inside the window), in the zone when zones are set. */
export async function runningPromotions(ex: Executor, country: string, zoneId: string, currency: string, at: Date): Promise<PromotionRow[]> {
  const r = await sql<PromotionRow>`
    SELECT * FROM promotions
    WHERE country = ${country} AND currency = ${currency} AND status = 'running'
      AND starts_at <= ${at} AND ${at} < ends_at
      AND (cardinality(zone_ids) = 0 OR ${zoneId} = ANY (zone_ids))
    ORDER BY created_at, promotion_id`.execute(ex);
  return r.rows;
}

/**
 * Owner decision 2026-12-11: the rider has used ALL his rides of this promotion (paid ends counted, not held ones): the
 * promotion is done for him, his slot is freed and he hands over (handover.ts).
 */
export async function ridesUsedUp(ex: Executor, p: Pick<PromotionRow, "promotion_id" | "rides_per_rider">, riderId: string): Promise<boolean> {
  const r = await sql<{ n: string }>`
    SELECT count(*) AS n FROM promotion_holds WHERE source_id = ${p.promotion_id} AND rider_id = ${riderId} AND state = 'counted'`.execute(ex);
  return Number(r.rows[0]!.n) >= p.rides_per_rider;
}

/** The rider's discounted rides of a promotion that are held or counted (released ones give the ride back). */
export async function ridesTaken(ex: Executor, promotionId: string, riderId: string): Promise<number> {
  const r = await sql<{ n: string }>`
    SELECT count(*) AS n FROM promotion_holds WHERE source_id = ${promotionId} AND rider_id = ${riderId} AND state IN ('held', 'counted')`.execute(ex);
  return Number(r.rows[0]!.n);
}
