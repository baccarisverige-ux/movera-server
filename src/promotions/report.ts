import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import { notFound } from "../http/errors.js";
import { runningAt } from "./lock.js";
import { inCountriesOf } from "./scope.js";
import { promotionById, type PromotionRow } from "./store.js";
import { promotionsEnabled } from "./switch.js";

/**
 * v0.18.213 draft (contract.json#promotions.results, Fable fix 6): the Results tab (riders reached, rides, discount paid,
 * budget left, card views / taps per design), the rider's own promotions (GET /promotions/mine: enrolled only, the
 * winning promotion's enabled designs for the Home card) and Movera's "Promotion cost" report per promotion / voucher.
 * The numbers come from the hold ledger and the voucher redemptions (the money records).
 */

export type Results = {
  promotionId: string;
  status: PromotionRow["status"];
  pausedReason: PromotionRow["paused_reason"];
  ridersReached: number;
  ridersWaiting: number;
  rides: number;
  /** Different riders with at least one paid discounted ride. */
  riders: number;
  discountPaid: { amountMinor: number; currency: string };
  /** What riders got off their rides (the counted discounts; the same number as discountPaid, the contract's name). */
  discountGiven: { amountMinor: number; currency: string };
  /** Movera credit paid to drivers for those rides: the movera_credit ledger entries, reversals taken off. */
  creditPaid: { amountMinor: number; currency: string };
  budget: { amountMinor: number; currency: string };
  held: { amountMinor: number; currency: string };
  budgetLeft: { amountMinor: number; currency: string };
  designs: Array<{ designId: string; mediaId: string; enabled: boolean; views: number; taps: number }>;
};

export async function results(ex: Executor, promotionId: string): Promise<Results> {
  const p = await promotionById(ex, promotionId);
  if (p === null) throw notFound("No such promotion.", "promotion_not_found");
  const e = await sql<{ enrolled: string; waiting: string }>`
    SELECT count(*) FILTER (WHERE state = 'enrolled') AS enrolled, count(*) FILTER (WHERE state = 'waiting') AS waiting
    FROM promotion_enrolments WHERE promotion_id = ${promotionId}`.execute(ex);
  const h = await sql<{ rides: string; riders: string; paid: string | null }>`
    SELECT count(*) AS rides, count(DISTINCT rider_id) AS riders, sum(amount_minor) AS paid FROM promotion_holds WHERE source_type = 'promotion' AND source_id = ${promotionId} AND state = 'counted'`.execute(ex);
  const d = await sql<{ design_id: string; media_id: string; enabled: boolean; views: string; taps: string }>`
    SELECT design_id, media_id, enabled, views, taps FROM promotion_designs WHERE promotion_id = ${promotionId} ORDER BY position, design_id`.execute(ex);
  const c = await sql<{ credit: string | null }>`
    SELECT sum(e.amount_minor) AS credit FROM promotion_holds h JOIN earnings_entries e ON e.trip_id = h.trip_id AND e.kind = 'movera_credit'
    WHERE h.source_type = 'promotion' AND h.source_id = ${promotionId} AND h.state = 'counted'`.execute(ex);
  const money = (amountMinor: number) => ({ amountMinor, currency: p.currency });
  const paid = Number(h.rows[0]!.paid ?? 0);
  return {
    promotionId,
    status: p.status,
    pausedReason: p.paused_reason,
    ridersReached: Number(e.rows[0]!.enrolled),
    ridersWaiting: Number(e.rows[0]!.waiting),
    rides: Number(h.rows[0]!.rides),
    riders: Number(h.rows[0]!.riders),
    discountPaid: money(paid),
    discountGiven: money(paid),
    creditPaid: money(Number(c.rows[0]!.credit ?? 0)),
    budget: money(Number(p.budget_minor)),
    held: money(Number(p.held_minor)),
    budgetLeft: money(Math.max(0, Number(p.budget_minor) - paid - Number(p.held_minor))),
    designs: d.rows.map((r) => ({ designId: r.design_id, mediaId: r.media_id, enabled: r.enabled, views: Number(r.views), taps: Number(r.taps) })),
  };
}

export type MinePromotion = {
  promotionId: string;
  names: PromotionRow["names"];
  texts: PromotionRow["texts"];
  percentOff: number;
  cap: { amountMinor: number; currency: string };
  minFare: { amountMinor: number; currency: string };
  categoryIds: string[];
  ridesLeft: number;
  endsAt: string;
  look: { bandColour: string; tagColour: string };
};

/** GET /promotions/mine: only promotions the rider is enrolled in, running now, with rides left; Home = the best one. */
export async function mine(ex: Executor, riderId: string, at: Date): Promise<{ promotions: MinePromotion[]; home: { promotionId: string; designs: Array<{ designId: string; mediaId: string; descriptions: unknown }> } | null }> {
  const rows = await sql<PromotionRow & { taken: string }>`
    SELECT p.*, (SELECT count(*) FROM promotion_holds h WHERE h.source_type = 'promotion' AND h.source_id = p.promotion_id AND h.rider_id = ${riderId}
                 AND h.state IN ('held', 'counted')) AS taken
    FROM promotion_enrolments e JOIN promotions p ON p.promotion_id = e.promotion_id
    WHERE e.rider_id = ${riderId} AND e.state = 'enrolled' AND p.status = 'running'
    ORDER BY p.percent_off DESC, p.cap_minor DESC, p.ends_at, p.created_at, p.promotion_id`.execute(ex);
  // The wiring (b2): a country whose switch went off after riders were enrolled shows nothing (off = today).
  const on = new Map<string, boolean>();
  for (const p of rows.rows) if (!on.has(p.country)) on.set(p.country, await promotionsEnabled(ex, p.country));
  const live = rows.rows.filter((p) => on.get(p.country) === true && runningAt({ startsAt: p.starts_at, endsAt: p.ends_at }, at) && Number(p.taken) < p.rides_per_rider);
  const promotions = live.map((p) => ({
    promotionId: p.promotion_id,
    names: p.names,
    texts: p.texts,
    percentOff: p.percent_off,
    cap: { amountMinor: Number(p.cap_minor), currency: p.currency },
    minFare: { amountMinor: Number(p.min_fare_minor), currency: p.currency },
    categoryIds: p.category_ids,
    ridesLeft: p.rides_per_rider - Number(p.taken),
    endsAt: p.ends_at.toISOString(),
    look: { bandColour: p.band_colour, tagColour: p.tag_colour },
  }));
  const best = live.find((p) => p.show_on_home);
  if (best === undefined) return { promotions, home: null };
  const designs = await sql<{ design_id: string; media_id: string; descriptions: unknown }>`
    SELECT design_id, media_id, descriptions FROM promotion_designs WHERE promotion_id = ${best.promotion_id} AND enabled ORDER BY position, design_id`.execute(ex);
  return { promotions, home: designs.rows.length === 0 ? null : { promotionId: best.promotion_id, designs: designs.rows.map((d) => ({ designId: d.design_id, mediaId: d.media_id, descriptions: d.descriptions })) } };
}

export type CostRow = { sourceType: "promotion" | "voucher"; sourceId: string; currency: string; count: number; cost: { amountMinor: number; currency: string } };

/**
 * Movera's "Promotion cost" in [from, to): per promotion the counted ride discounts (count = rides), per voucher the
 * wallet credits it gave (count = riders who redeemed). Both are Movera-funded. `who`: only his countries' rows.
 */
export async function costReport(ex: Executor, from: Date, to: Date, who: { zones?: readonly string[] } = { zones: ["*"] }): Promise<CostRow[]> {
  const r = await sql<{ source_type: "promotion" | "voucher"; source_id: string; currency: string; n: string; amount: string }>`
    SELECT 'promotion' AS source_type, source_id, currency, count(*) AS n, sum(amount_minor) AS amount FROM promotion_holds
    WHERE state = 'counted' AND settled_at >= ${from} AND settled_at < ${to}
      AND ${inCountriesOf(who, sql`(SELECT p.country FROM promotions p WHERE p.promotion_id = source_id)`)} GROUP BY source_id, currency
    UNION ALL
    SELECT 'voucher' AS source_type, voucher_id AS source_id, currency, count(*) AS n, sum(amount_minor) AS amount FROM voucher_redemptions
    WHERE created_at >= ${from} AND created_at < ${to}
      AND ${inCountriesOf(who, sql`(SELECT v.country FROM vouchers v WHERE v.voucher_id = voucher_redemptions.voucher_id)`)} GROUP BY voucher_id, currency
    ORDER BY source_type, source_id, currency`.execute(ex);
  return r.rows.map((x) => ({ sourceType: x.source_type, sourceId: x.source_id, currency: x.currency, count: Number(x.n), cost: { amountMinor: Number(x.amount), currency: x.currency } }));
}
