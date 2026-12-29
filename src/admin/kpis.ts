import { sql } from "kysely";
import { adminCoversZone, type Principal } from "../auth/guard.js";
import { contract } from "../contract/contract.js";
import type { Executor, Trx } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";

/**
 * Key numbers per zone and zone-local day (contract v0.9.0 §16, contract.json#kpis; owner, 2026-10-27): today is
 * counted live from the trips, earlier days come from kpi_days, written each night by the summary job (a re-run
 * replaces the same rows) and by the backfill command.
 */

const MAX_DAYS = (contract as unknown as { kpis: { maxDays: number } }).kpis.maxDays;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export type Figures = {
  completedTrips: number;
  cancelledTrips: number;
  noShows: number;
  gross: number;
  commission: number;
  driverEarnings: number;
  pickupPay: number;
  driverBonus: number;
  cashCollected: number;
  walletApplied: number;
  newRiders: number;
  newDrivers: number;
  /** v0.10.3 (contract.json#kpis.money): tips apart, refunds on the trip's day, cancel/no-show fees, what Movera keeps. */
  tips: number;
  refunds: number;
  fees: number;
  moveraEarnings: number;
  /** v0.18.209 (contract.json#moveraCredit.kpi): Σ movera_credit entries of the day's trips (reversals included). */
  promotionCost: number;
  /**
   * 0.18.343 (contract.json#kpis.money.cardLosses): card money of the day's trips that did not stay with Movera: lost bank
   * disputes (the disputed amount; the driver's share comes back as an adjustment entry) and written-off card debts.
   */
  cardLosses: number;
};

type Zone = { zone_id: string; time_zone: string; currency: string };

/** v0.18.82 S5 J5: a paid trip end (moneyBase.kpiMoney). */
const PAID_END = sql`(status = 'completed' OR payment_status IN ('captured', 'partially_refunded', 'refunded'))`;
/** The trip's outstanding_fee line (an older fee it carried, counted on its own day), 0 when none (rules/commission.ts debtOf). */
const DEBT_LINE = sql`coalesce((SELECT sum((l->'amount'->>'amountMinor')::bigint) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(fare_lines) = 'array' THEN fare_lines ELSE '[]'::jsonb END) l WHERE l->>'code' = 'outstanding_fee'), 0)`;

/** DEBT_LINE read from the trips row aliased t. */
const TRIP_DEBT_LINE = sql`coalesce((SELECT sum((l->'amount'->>'amountMinor')::bigint) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(t.fare_lines) = 'array' THEN t.fare_lines ELSE '[]'::jsonb END) l WHERE l->>'code' = 'outstanding_fee'), 0)`;

/** The figures of one zone for one zone-local day (YYYY-MM-DD), counted from the trips. */
export async function countDay(ex: Executor, zone: Zone, day: string): Promise<Figures> {
  const bounds = sql`(${day}::date::timestamp AT TIME ZONE ${zone.time_zone})`;
  const next = sql`((${day}::date + 1)::timestamp AT TIME ZONE ${zone.time_zone})`;
  // The day's ended trips whose money is counted. v0.18.87 BQ-M19 (supervisor must-fix 1): expired and failed too — a
  // reassigned trip with a lost-driver bonus that then finds no driver ends expired, and that bonus is Movera's money.
  // Those trips have no fare, fee, refund or other earnings entry, so only their bonus entries count.
  const DAY_TRIPS = sql`SELECT trip_id FROM trips
       WHERE zone_id = ${zone.zone_id} AND coalesce(ended_at, updated_at) >= ${bounds} AND coalesce(ended_at, updated_at) < ${next}
         AND status IN ('completed', 'no_show', 'cancelled_by_rider', 'cancelled_by_driver', 'cancelled_by_admin', 'cancelled_by_system', 'expired', 'failed')`;
  // v0.18.82 S5 J5 (contract.json#moneyBase.kpiMoney, owner 107): money counts every PAID trip end — completed, ended
  // early by the rider, ended by the driver with the rider on board (payment captured / partially_refunded / refunded;
  // a completed trip is paid at completion, and older completed rows without a payment status stay counted as before).
  // gross leaves the outstanding_fee line out: that old fee is counted once, on the day it was charged (rider_fees below).
  const trips = await sql<Record<string, string>>`
    SELECT count(*) FILTER (WHERE status = 'completed') AS completed,
           count(*) FILTER (WHERE status LIKE 'cancelled_by_%') AS cancelled,
           count(*) FILTER (WHERE status = 'no_show' AND NOT coalesce(cancellation ? 'reversal', false)) AS no_shows,
           coalesce(sum(fare_minor - ${DEBT_LINE}) FILTER (WHERE ${PAID_END}), 0) AS gross,
           coalesce(sum(commission_minor) FILTER (WHERE ${PAID_END}), 0) AS commission,
           coalesce(sum(cash_collected_minor), 0) AS cash,
           coalesce(sum(wallet_applied_minor) FILTER (WHERE status = 'completed'), 0) AS wallet
      FROM trips
     WHERE zone_id = ${zone.zone_id} AND coalesce(ended_at, updated_at) >= ${bounds} AND coalesce(ended_at, updated_at) < ${next}
       AND status IN ('completed', 'no_show', 'cancelled_by_rider', 'cancelled_by_driver', 'cancelled_by_admin', 'cancelled_by_system')`.execute(ex);
  // A new rider: their first trip ever was booked that day in this zone. A new driver: signed up that day, this zone first.
  // S05 A5: the day's trips in this zone (trips_zone_created) that no earlier trip of the same rider precedes, ordered
  // by (created_at, trip_id) exactly as the first-trip rule always was (trips_rider_created), instead of every trip ever.
  // `e.created_at <= t.created_at` is the index bound: without it the OR left only rider_id in the index condition, so
  // every later trip of the rider was read and filtered out (CI flake, server #184).
  const riders = await sql<{ n: string }>`
    SELECT count(*) AS n FROM trips t
     WHERE t.zone_id = ${zone.zone_id} AND t.created_at >= ${bounds} AND t.created_at < ${next}
       AND NOT EXISTS (SELECT 1 FROM trips e WHERE e.rider_id = t.rider_id AND e.created_at <= t.created_at
                         AND (e.created_at < t.created_at OR e.trip_id < t.trip_id))`.execute(ex);
  const drivers = await sql<{ n: string }>`
    SELECT count(*) AS n FROM drivers WHERE zone_ids[1] = ${zone.zone_id} AND created_at >= ${bounds} AND created_at < ${next}`.execute(ex);
  // v0.10.3 money of the same trips (the trip's day): fees charged (not waived), the driver's share of them, tips, refunds done.
  const money = await sql<Record<string, string>>`
    WITH day_trips AS (${DAY_TRIPS})
    SELECT (SELECT coalesce(sum(amount_minor), 0) FROM rider_fees WHERE status NOT IN ('waived', 'refunded') AND trip_id IN (SELECT trip_id FROM day_trips)) AS fees,
           -- One read of the day's earnings entries. v0.18.82 S5 J5 (moneyBase.kpiMoney): the driver's money of the day's trips
           -- comes from them; adjustment = Movera's pay changes (driver-pay, an admin's pay delta; a refund taken from the
           -- driver is negative).
           e.fee_share, e.earnings, e.pickup, e.bonus, e.adjustments, e.tips, e.credit,
           (SELECT coalesce(sum(amount_minor), 0) FROM refunds WHERE status = 'done' AND trip_id IN (SELECT trip_id FROM day_trips)) AS refunds,
           (SELECT coalesce(sum(amount_minor), 0) FROM card_disputes WHERE status = 'lost' AND trip_id IN (SELECT trip_id FROM day_trips))
             + (SELECT coalesce(sum(amount_minor), 0) FROM rider_card_debts WHERE status = 'written_off' AND trip_id IN (SELECT trip_id FROM day_trips)) AS card_losses
      FROM (SELECT coalesce(sum(amount_minor) FILTER (WHERE kind = 'fee_share'), 0) AS fee_share,
                   coalesce(sum(amount_minor) FILTER (WHERE kind = 'trip'), 0) AS earnings,
                   coalesce(sum(amount_minor) FILTER (WHERE kind = 'pickup_pay'), 0) AS pickup,
                   coalesce(sum(amount_minor) FILTER (WHERE kind = 'bonus'), 0) AS bonus,
                   coalesce(sum(amount_minor) FILTER (WHERE kind = 'adjustment'), 0) AS adjustments,
                   coalesce(sum(amount_minor) FILTER (WHERE kind = 'tip'), 0) AS tips,
                   coalesce(sum(amount_minor) FILTER (WHERE kind = 'movera_credit'), 0) AS credit
              FROM earnings_entries WHERE trip_id IN (SELECT trip_id FROM day_trips)) e`.execute(ex);
  // v0.18.87 BQ-M19 (contract.json#moneyBase.bonusOutsideCommission): the bonus entries outside the trip's commission
  // (the lost-driver payment, a bonus after the paid end) are Movera's pay changes, taken off once. Inside is what the
  // STORED commission holds, never a timestamp: on a paid trip inside = fare − debtCollected − driverEarnings − pickupPay −
  // commission (an old row whose commission a later bonus rewrote holds it, so it is not taken off twice); outside = the
  // trip's bonus entries − inside; with no paid end every bonus entry is outside.
  const bonusRows = await sql<{ trip_id: string; paid: string; inside: string }>`
    WITH day_trips AS (${DAY_TRIPS})
    SELECT b.trip_id, b.paid,
           CASE WHEN (t.status = 'completed' OR t.payment_status IN ('captured', 'partially_refunded', 'refunded')) AND t.commission_minor IS NOT NULL
                THEN t.fare_minor - ${TRIP_DEBT_LINE} - coalesce(t.driver_earnings_minor, 0) - coalesce(t.pickup_pay_minor, 0) - t.commission_minor
                ELSE 0 END AS inside
      FROM (SELECT trip_id, sum(amount_minor) AS paid FROM earnings_entries WHERE kind = 'bonus' AND trip_id IN (SELECT trip_id FROM day_trips) GROUP BY trip_id) b
      JOIN trips t ON t.trip_id = b.trip_id`.execute(ex);
  let bonusOutside = 0;
  for (const r of bonusRows.rows) {
    const paid = Number(r.paid);
    const inside = Number(r.inside);
    // Kept within [0, the trip's bonus entries]: a row whose commission did not come from its own columns can never add
    // money or take off more than was paid. Not in the contract text yet, so every time it acts it is logged (ids and
    // amounts only, no personal data) — the one-off kpi-resum re-sums old days (owner 107).
    if (inside < 0 || inside > paid) console.warn(JSON.stringify({ msg: "kpi bonus outside commission clamped", zoneId: zone.zone_id, day, tripId: r.trip_id, entries: paid, inside }));
    bonusOutside += Math.max(0, Math.min(paid, paid - inside));
  }
  // v0.18.110 BQ-V44 (contract.json#bonusCampaigns.money.kpi, supervisor MF8): the bonus campaign awards of the zone,
  // on the zone-local day of the award's SERVER time (the entry's at = earnedAt). They have no trip, so the trip read
  // above never sees them: driverBonus + and moveraEarnings − once (moneyBase.bonusOutsideCommission.campaign). Here in
  // countDay, so the live day, the nightly summary, resumTripDay and kpi-resum all count them the same way. From the
  // zone's campaigns (an award lies inside its window, so start_date ≤ day ≤ end_date) to their entries by bonus_progress.
  const campaigns = await sql<{ n: string }>`
    SELECT coalesce(sum(e.amount_minor), 0) AS n
      FROM bonus_campaigns c
      JOIN bonus_progress p ON p.bonus_id = c.bonus_id AND p.entry_id IS NOT NULL
      JOIN earnings_entries e ON e.entry_id = p.entry_id AND e.bonus_id = c.bonus_id
     WHERE c.zone_id = ${zone.zone_id} AND c.start_date <= ${day}::date AND c.end_date >= ${day}::date
       AND e.at >= ${bounds} AND e.at < ${next}`.execute(ex);
  const campaignBonus = Number(campaigns.rows[0]!.n);
  const t = trips.rows[0]!;
  const m = money.rows[0]!;
  const fees = Number(m["fees"]);
  return {
    completedTrips: Number(t["completed"]),
    cancelledTrips: Number(t["cancelled"]),
    noShows: Number(t["no_shows"]),
    gross: Number(t["gross"]) + fees,
    commission: Number(t["commission"]),
    driverEarnings: Number(m["earnings"]),
    pickupPay: Number(m["pickup"]),
    driverBonus: Number(m["bonus"]) + campaignBonus,
    cashCollected: Number(t["cash"]),
    walletApplied: Number(t["wallet"]),
    newRiders: Number(riders.rows[0]!.n),
    newDrivers: Number(drivers.rows[0]!.n),
    tips: Number(m["tips"]),
    refunds: Number(m["refunds"]),
    fees,
    // v0.18.13 (audit 2026-11-02 H2): commission_minor already has pickup pay and the driver bonus taken off
    // (rules/commission.ts), so they are not taken off again; refunds Movera paid back are taken off.
    // v0.18.82 S5 J5 (contract.json#kpis.money.moveraEarnings, M3): Movera's pay changes are taken off too.
    // v0.18.87 BQ-M19 (moneyBase.bonusOutsideCommission): and the bonus entries outside commission, once.
    // v0.18.110 BQ-V44 (MF8): and the bonus campaign awards of the day, once.
    // v0.18.209 (contract.json#moveraCredit.kpi): and Movera's credits for its discounts (promotionCost), once.
    // 0.18.343 (contract.json#kpis.money.cardLosses): and the card money that did not stay with Movera, once.
    moveraEarnings: Number(t["commission"]) + fees - Number(m["fee_share"]) - Number(m["adjustments"]) - bonusOutside - campaignBonus - Number(m["refunds"]) - Number(m["credit"]) - Number(m["card_losses"]),
    promotionCost: Number(m["credit"]),
    cardLosses: Number(m["card_losses"]),
  };
}

/** Today's date in the zone (YYYY-MM-DD). */
export async function zoneToday(ex: Executor, timeZone: string, now: Date): Promise<string> {
  const row = await sql<{ d: string }>`SELECT to_char(${now}::timestamptz AT TIME ZONE ${timeZone}, 'YYYY-MM-DD') AS d`.execute(ex);
  return row.rows[0]!.d;
}

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Writes (or rewrites) one zone-day row of the summary. */
export async function summarizeDay(trx: Trx, zone: Zone, day: string, now: Date): Promise<void> {
  const f = await countDay(trx, zone, day);
  const values = {
    currency: zone.currency,
    completed_trips: f.completedTrips,
    cancelled_trips: f.cancelledTrips,
    no_shows: f.noShows,
    gross_minor: f.gross,
    commission_minor: f.commission,
    driver_earnings_minor: f.driverEarnings,
    pickup_pay_minor: f.pickupPay,
    driver_bonus_minor: f.driverBonus,
    cash_collected_minor: f.cashCollected,
    wallet_applied_minor: f.walletApplied,
    new_riders: f.newRiders,
    new_drivers: f.newDrivers,
    tips_minor: f.tips,
    refunds_minor: f.refunds,
    fees_minor: f.fees,
    movera_earnings_minor: f.moveraEarnings,
    promotion_cost_minor: f.promotionCost,
    card_losses_minor: f.cardLosses,
    computed_at: now,
  };
  await trx
    .insertInto("kpi_days")
    .values({ zone_id: zone.zone_id, day, ...values })
    .onConflict((c) => c.columns(["zone_id", "day"]).doUpdateSet(values))
    .execute();
}

/**
 * The nightly summary: for every zone, every day from `from` (default: the day after the last summarized one, else
 * the first trip's day of any zone) up to yesterday in the zone's time. Safe to run again. Returns the zone-days written.
 */
export async function summarize(trx: Trx, now: Date, from?: string): Promise<number> {
  if (from !== undefined && !DATE.test(from)) throw badRequest("from must be YYYY-MM-DD.", "invalid_range");
  const zones = await trx.selectFrom("zones").select(["zone_id", "time_zone", "currency"]).execute();
  let written = 0;
  for (const zone of zones) {
    const today = await zoneToday(trx, zone.time_zone, now);
    let start = from;
    if (start === undefined) {
      const last = await trx.selectFrom("kpi_days").select(sql<string>`to_char(max(day), 'YYYY-MM-DD')`.as("d")).where("zone_id", "=", zone.zone_id).executeTakeFirst();
      if (last?.d) start = addDays(last.d, 1);
      else {
        // From the first trip anywhere: a zone without trips gets real zero rows, so a period total is never
        // "not connected" only because a quiet zone had nothing to sum.
        const first = await sql<{ d: string | null }>`SELECT to_char(min(created_at) AT TIME ZONE ${zone.time_zone}, 'YYYY-MM-DD') AS d FROM trips`.execute(trx);
        if (!first.rows[0]?.d) continue;
        start = first.rows[0].d;
      }
    }
    for (let day = start; day < today; day = addDays(day, 1)) {
      await summarizeDay(trx, zone, day, now);
      written += 1;
    }
  }
  return written;
}

const FIELD_COLUMNS: [keyof Figures, string][] = [
  ["completedTrips", "completed_trips"], ["cancelledTrips", "cancelled_trips"], ["noShows", "no_shows"], ["gross", "gross_minor"], ["commission", "commission_minor"],
  ["driverEarnings", "driver_earnings_minor"], ["pickupPay", "pickup_pay_minor"], ["driverBonus", "driver_bonus_minor"], ["cashCollected", "cash_collected_minor"],
  ["walletApplied", "wallet_applied_minor"], ["newRiders", "new_riders"], ["newDrivers", "new_drivers"],
  ["tips", "tips_minor"], ["refunds", "refunds_minor"], ["fees", "fees_minor"], ["moveraEarnings", "movera_earnings_minor"],
];

/**
 * v0.10.3: a refund counts on its trip's day, so a refund for a trip of an earlier day re-sums that day's summary row
 * at once (today's row is live anyway).
 */
export async function resumTripDay(trx: Trx, tripId: string, now: Date): Promise<void> {
  const row = await sql<{ zone_id: string; time_zone: string; currency: string; d: string }>`
    SELECT z.zone_id, z.time_zone, z.currency, to_char(coalesce(t.ended_at, t.updated_at) AT TIME ZONE z.time_zone, 'YYYY-MM-DD') AS d
      FROM trips t JOIN zones z ON z.zone_id = t.zone_id WHERE t.trip_id = ${tripId}`.execute(trx);
  const r = row.rows[0];
  if (!r) return;
  if (r.d >= (await zoneToday(trx, r.time_zone, now))) return;
  await summarizeDay(trx, r, r.d, now);
}

/** GET /admin/kpis: one KpiDay per zone and day in [fromDate, toDate]; today live, earlier days from the summary. */
export async function kpis(ex: Executor, who: Principal, input: { zoneId?: string; fromDate?: string; toDate?: string }, now: Date) {
  if (input.zoneId && !adminCoversZone(who, input.zoneId)) throw new ApiError("forbidden", "This zone is outside your scope.", { reason: "zone_out_of_scope" });
  let zones = await ex.selectFrom("zones").select(["zone_id", "time_zone", "currency"]).orderBy("zone_id").execute();
  zones = zones.filter((z) => (input.zoneId ? z.zone_id === input.zoneId : adminCoversZone(who, z.zone_id)));
  const days = [];
  for (const zone of zones) {
    const today = await zoneToday(ex, zone.time_zone, now);
    const to = input.toDate ?? today;
    const from = input.fromDate ?? to;
    if (!DATE.test(from) || !DATE.test(to) || from > to) throw badRequest("fromDate and toDate are YYYY-MM-DD, fromDate first.", "invalid_range");
    if ((Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 > MAX_DAYS) throw badRequest(`At most ${MAX_DAYS} days.`, "invalid_range");
    const stored = await ex.selectFrom("kpi_days").selectAll().select(sql<string>`to_char(day, 'YYYY-MM-DD')`.as("d")).where("zone_id", "=", zone.zone_id).where("day", ">=", from).where("day", "<=", to < today ? to : addDays(today, -1)).execute();
    const byDay = new Map(stored.map((row) => [row.d, row as unknown as Record<string, string | number>]));
    for (let day = from; day <= to && day <= today; day = addDays(day, 1)) {
      if (day === today) {
        days.push({ date: day, zoneId: zone.zone_id, source: "live" as const, currency: zone.currency, ...(await countDay(ex, zone, day)) });
        continue;
      }
      const row = byDay.get(day);
      // A past day the summary has not reached yet is left out (never shown as zeros).
      if (!row) continue;
      days.push({ date: day, zoneId: zone.zone_id, source: "summary" as const, currency: zone.currency, ...(Object.fromEntries(FIELD_COLUMNS.map(([field, column]) => [field, Number(row[column])])) as Omit<Figures, "promotionCost" | "cardLosses">),
        // v0.18.209: KpiDay.promotionCost is absent on a day summed before migration 0162 (never shown as 0).
        ...(row["promotion_cost_minor"] !== null && row["promotion_cost_minor"] !== undefined ? { promotionCost: Number(row["promotion_cost_minor"]) } : {}),
        // 0.18.343: KpiDay.cardLosses is absent on a day summed before migration 0256 (never shown as 0).
        ...(row["card_losses_minor"] !== null && row["card_losses_minor"] !== undefined ? { cardLosses: Number(row["card_losses_minor"]) } : {}) });
    }
  }
  return { days, generatedAt: now.toISOString() };
}
