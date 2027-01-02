import { sql } from "kysely";
import "../payments/cardSchema.js";
import { minusPayoutsOwed, owedByDriver } from "../drivers/owes.js";
import { assertCoversDriver, recordPaidToMovera } from "./driversOwing.js";
import { CARD_JOB_LOCK, solveRefusedAlert } from "../payments/cardOps.js";
import type { Principal } from "../auth/guard.js";
import { adminCoversZone } from "../auth/guard.js";
import { contract } from "../contract/contract.js";
import type { Executor, Trx } from "../db/db.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { newId } from "../ids.js";
import { audit } from "./audit.js";
import { cursorOf, readCursor, zonesOf } from "./lists.js";
import { firstPageTotal, totalAfterPage, withTotal } from "./listTotal.js";
import { standardKey } from "../config/service.js";
import { freezePayoutSummary, payoutSummaries, type PayoutSummary } from "./payoutSummary.js";
import { frozenPartsOf, moveraPartsOf, type MoveraPart } from "./payoutParts.js";
import { notify } from "../notifications/service.js";
import { ownLanguage, personCountry, pickNoticeLanguage, TEXT_LANGUAGE } from "../notifications/noticeLanguage.js";
import { moneyShown } from "../rules/money.js";
import { payoutDetails, type PayoutDetails } from "./payoutDetails.js";
import { cardJobPaysPayout, payoutDayInZone } from "../config/bankDetailsMode.js";
import { isBankApproved, isBankStopped } from "../drivers/bankApproved.js";
import { payeeBanks } from "../drivers/bankReview.js";
import { runningBankHold } from "../payments/bankChange.js";
import { COMPANY_STOP_REASON, companyOfPayout, insideCompany, isCompanyMember, leftStaysOf, payeeOfPayoutSql, payeesOf, refuseCompanyPayout, splitCompanyOf } from "../payments/companyStop.js";

/**
 * Payouts (contract v0.9.0 §16, contract.json#payouts, fixtures/payouts.json; owner decisions of 2026-10-27).
 * A payout takes the driver's earnings entries of a period that are in no payout yet and links them, so an entry is
 * paid once. amount = trips + waiting + pickup pay + bonus + tips + fees − cash collected, and may be negative.
 */

export type PayoutLineCode = "trips" | "waiting" | "pickup_pay" | "bonus" | "tips" | "cash_collected" | "fees" | "paid_to_movera" | "movera_credit" | "cleaning_fee";
export const PAYOUT_LINES = (contract as unknown as { payouts: { lines: PayoutLineCode[] } }).payouts.lines;

export type PayoutEntry = { kind: string; amountMinor: number; cashMinor: number; waitingMinor: number };

const WAITING_LINES = new Set(["waiting", "stop_waiting"]);

/** The waiting part of a trip's fare (its waiting and stop_waiting lines: 100 % the driver's). */
export function waitingOf(fareLines: unknown): number {
  if (!Array.isArray(fareLines)) return 0;
  let total = 0;
  for (const line of fareLines as { code?: string; amount?: { amountMinor?: number } }[]) {
    if (line && WAITING_LINES.has(line.code ?? "")) total += Number(line.amount?.amountMinor ?? 0);
  }
  return total;
}

/** The lines of a payout from its entries (the reference engine's payout(), reference_check.py). */
export function payoutLines(entries: readonly PayoutEntry[]): { lines: { code: PayoutLineCode; amountMinor: number; count?: number }[]; tripCount: number; amountMinor: number } {
  const sums = Object.fromEntries(PAYOUT_LINES.map((code) => [code, 0])) as Record<PayoutLineCode, number>;
  let trips = 0;
  for (const entry of entries) {
    switch (entry.kind) {
      case "trip":
        trips += 1;
        sums.waiting += entry.waitingMinor;
        sums.trips += entry.amountMinor - entry.waitingMinor;
        sums.cash_collected -= entry.cashMinor;
        break;
      case "adjustment":
        sums.trips += entry.amountMinor;
        break;
      case "pickup_pay":
        sums.pickup_pay += entry.amountMinor;
        break;
      case "bonus":
        sums.bonus += entry.amountMinor;
        break;
      case "tip":
        sums.tips += entry.amountMinor;
        // v0.18.10 (contract.json#finish.tips): a cash tip is already in the driver's hand.
        sums.cash_collected -= entry.cashMinor;
        break;
      case "fee_share":
        sums.fees += entry.amountMinor;
        break;
      // S5 J8 (contract v0.18.84 debtModel.driverOwes.paidMovera): money he paid Movera another way (Swish, bank).
      case "paid_to_movera":
        sums.paid_to_movera += entry.amountMinor;
        break;
      // v0.18.209 (contract.json#moveraCredit.payoutLine): Movera's credit for its discounts (a reversal is negative).
      case "movera_credit":
        sums.movera_credit += entry.amountMinor;
        break;
      // v0.18.260 (Q77, owner "Takes 100%"): a PAID cleaning fee, the driver's whole amount, once (one entry per trip).
      case "cleaning_fee":
        sums.cleaning_fee += entry.amountMinor;
        break;
    }
  }
  const lines = PAYOUT_LINES.filter((code) => sums[code] !== 0 || code === "trips").map((code) => ({ code, amountMinor: sums[code], ...(code === "trips" ? { count: trips } : {}) }));
  return { lines, tripCount: trips, amountMinor: PAYOUT_LINES.reduce((sum, code) => sum + sums[code], 0) };
}

export type PayoutRow = {
  payout_id: string;
  driver_id: string;
  zone_id: string | null;
  currency: string;
  amount_minor: string | number;
  lines: unknown;
  trip_count: number;
  source: "weekly" | "manual";
  status: "pending" | "pending_approval" | "paid";
  period_start: Date;
  period_end: Date;
  note: string | null;
  created_at: Date;
  paid_at: Date | null;
  paid_by: string | null;
  /** v0.18.95 BQ-M26 (0109): both views of Payout.summary, frozen when marked paid; null while unpaid. */
  paid_summary?: unknown;
  /** L-COMPANY-PAY release 1 (0230): whose money a split payout is (null = the driver's own); not in the API yet. */
  payee_fleet_id?: string | null;
  payee_split?: boolean;
  /** 0.18.343 (0257, debtModel.driverOwesNetting): the part settled against what he owed when paid by hand. */
  settled_debt_minor?: string | number | null;
  first_name?: string | null;
  last_name?: string | null;
};

/** The Payout an admin sees (with the lines), or the driver (totals only); v0.18.89 §90: both with summary (two amounts). */
export function payoutView(row: PayoutRow, viewer: "admin" | "driver", summary?: PayoutSummary, moveraParts?: readonly MoveraPart[], details?: PayoutDetails, dueLocal?: string | null) {
  const money = (minor: number | string) => ({ amountMinor: Number(minor), currency: row.currency });
  const lines = (row.lines as { code: string; amountMinor: number; count?: number }[]).map((line) => ({ code: line.code, amount: money(line.amountMinor), ...(line.count !== undefined ? { count: line.count } : {}) }));
  return {
    payoutId: row.payout_id,
    driverId: row.driver_id,
    amount: money(row.amount_minor),
    // v0.18.39 A2 (owner Q4): the driver app shows a run waiting for approval as pending.
    status: viewer === "driver" && row.status === "pending_approval" ? "pending" : row.status,
    periodStart: row.period_start.toISOString(),
    periodEnd: row.period_end.toISOString(),
    createdAt: row.created_at.toISOString(),
    ...(row.paid_at ? { paidAt: row.paid_at.toISOString() } : {}),
    source: row.source,
    tripCount: row.trip_count,
    // v0.18.89 §90 BQ-M22 (contract.json#priceDisplay.payoutSummary): Driver gets / Movera gets, amounts only.
    ...(summary ? { summary } : {}),
    // v0.18.209 (contract.json#moveraCredit.payoutParts): each Movera part (driver and admin), only with movera_credit entries.
    ...(moveraParts?.length ? { moveraParts } : {}),
    // v0.18.225 (contract.json#driverPayoutDetails): the lines of the week and its "Other" items, both views.
    ...(details ? { breakdown: details.breakdown, adjustments: details.adjustments } : {}),
    // v0.18.225 (driverPayoutDetails.payoutDueLocal): driver view, unpaid payout, his next payout moment (wall clock).
    ...(viewer === "driver" && dueLocal && row.status !== "paid" ? { payoutDueLocal: dueLocal } : {}),
    ...(viewer === "admin"
      ? {
          lines,
          ...(row.first_name ? { driverName: [row.first_name, row.last_name].filter(Boolean).join(" ") } : {}),
          ...(row.zone_id ? { zoneId: row.zone_id } : {}),
          ...(row.paid_by ? { paidBy: row.paid_by } : {}),
          // 0.18.343 (debtModel.driverOwesNetting): of which settled against what he owed (paid by hand).
          ...(Number(row.settled_debt_minor ?? 0) > 0 ? { settledAgainstDebt: money(row.settled_debt_minor!) } : {}),
          ...(row.note ? { note: row.note } : {}),
        }
      : {}),
  };
}

/**
 * Makes the payouts for a driver from the unpaid entries in [from, to): one per currency (v0.18.13, audit M1: kr and
 * € are never added). Returns the payouts made (none when there is nothing to pay). The entries are locked, so two
 * runs (the job and an admin, or two admins) never take the same entry.
 *
 * J8b (J8 supervisor round 3 SF1; owner Q-M3 "Next payout" + Q-S5-7 "Carry over": "Driver paid Movera" settles the
 * carried rest first, oldest first): a period that comes out below 0 also takes the money he paid Movera AFTER the
 * period ended and that is in no payout yet (unlinked paid_to_movera entries dated at or after `to`: recorded between
 * the period's end and this row, or while his payouts were paused), oldest first, up to what brings the payout to 0.
 * It is the same payout the click would have settled had the row existed. An entry larger than the rest is split in
 * two with the same time and the same total (whole minor units); only its part goes into this payout. Without this the
 * old period stayed below 0 and the next payout paid his own money back to him.
 */
export async function makePayouts(trx: Trx, input: { driverId: string; from: Date; to: Date; source: "weekly" | "manual"; by: string | null; note?: string; entriesFrom?: Date; waitForApproval?: boolean }, now: Date): Promise<PayoutRow[]> {
  const entries = await trx
    .selectFrom("earnings_entries as e")
    .leftJoin("trips as t", "t.trip_id", "e.trip_id")
    .select(["e.entry_id", "e.kind", "e.currency", "e.amount_minor", "e.cash_minor", "t.fare_lines", "e.payee_fleet_id", "e.payee_stamped"])
    .where("e.driver_id", "=", input.driverId)
    .where("e.payout_id", "is", null)
    .where("e.at", ">=", input.entriesFrom ?? input.from)
    .where("e.at", "<", input.to)
    .orderBy("e.at")
    .forUpdate("e")
    .execute();
  if (entries.length === 0) return [];
  const driver = await trx.selectFrom("drivers").select(["zone_ids"]).where("driver_id", "=", input.driverId).executeTakeFirst();
  // L-COMPANY-PAY / L-COMPANY-MIXED-WEEK release 1: one payout per currency AND payee, by each entry's stamp (0230), so
  // the week of joining or leaving is cut at that moment. A period with an entry from before the stamp is never guessed:
  // it is made as today, one payout per currency, not split.
  const split = SPLIT_BY_PAYEE && entries.every((e) => e.payee_stamped);
  const groups = new Map<string, { currency: string; payee: string | null; list: typeof entries }>();
  for (const e of entries) {
    const payee = split ? e.payee_fleet_id : null;
    const key = `${e.currency}|${payee ?? ""}`;
    const g = groups.get(key) ?? { currency: e.currency, payee, list: [] };
    g.list.push(e);
    groups.set(key, g);
  }
  const made: PayoutRow[] = [];
  let n = 0;
  for (const { currency, payee, list } of groups.values()) {
    const own = list.map((e) => ({ kind: e.kind, amountMinor: Number(e.amount_minor), cashMinor: Number(e.cash_minor ?? 0), waitingMinor: e.kind === "trip" ? waitingOf(e.fare_lines) : 0 }));
    // J8b: the money he paid Movera after this period ended settles this period first (read under the entry locks).
    // Q40: the debt stays the driver's: only his own payout takes it, never a company's.
    const paidLater = payee === null ? await paidAfterPeriod(trx, input.driverId, currency, input.to, -payoutLines(own).amountMinor) : [];
    const calc = payoutLines([...own, ...paidLater.map((p) => ({ kind: "paid_to_movera", amountMinor: p.take, cashMinor: 0, waitingMinor: 0 }))]);
    const payoutId = newId("pyt", now.getTime() + n++);
    const row = await trx
      .insertInto("payouts")
      .values({
        payout_id: payoutId,
        driver_id: input.driverId,
        zone_id: driver?.zone_ids[0] ?? null,
        currency,
        amount_minor: calc.amountMinor,
        lines: JSON.stringify(calc.lines),
        trip_count: calc.tripCount,
        source: input.source,
        period_start: input.from,
        period_end: input.to,
        note: input.note ?? null,
        created_by: input.by,
        created_at: now,
        // v0.18.39 A2 (owner Q4, contract.json#payoutMode): a manual country's scheduled run waits for an admin.
        ...(input.waitForApproval ? { status: "pending_approval" as const } : {}),
        payee_fleet_id: payee,
        payee_split: split,
      })
      // payouts_weekly_once_payee (0230): one weekly payout per driver, period, currency and payee.
      .onConflict((c) => c.doNothing())
      .returningAll()
      .executeTakeFirst();
    if (row === undefined) continue;
    const linked = list.map((e) => e.entry_id);
    for (const p of paidLater) {
      if (p.take === p.amountMinor) {
        linked.push(p.entryId);
        continue;
      }
      // The split: the entry keeps what is left for a later payout; its part for this payout is a new entry (same time).
      await trx.updateTable("earnings_entries").set({ amount_minor: p.amountMinor - p.take }).where("entry_id", "=", p.entryId).execute();
      const partId = newId("ern", now.getTime() + n++);
      // The part keeps the payee of the entry it comes from (0230: stamped by the writer, the trigger leaves it).
      await trx.insertInto("earnings_entries").values({ entry_id: partId, driver_id: input.driverId, trip_id: null, kind: "paid_to_movera", currency, amount_minor: p.take, gross_minor: null, commission_minor: null, cash_minor: null, payout_id: payoutId, at: p.at, payee_fleet_id: p.payeeFleetId, payee_stamped: p.payeeStamped }).execute();
      // J8b round 2 (supervisor SF1): one audit row per split. `entryId` is the entry of the admin's payment (named in
      // the audit row driver.paid_movera, detail.entries), so every part leads back to the one payment and its total.
      await audit(trx, { adminId: input.by, action: "driver.paid_movera_split", targetType: "driver", targetId: input.driverId, zoneId: driver?.zone_ids[0] ?? null, detail: { entryId: p.entryId, currency, amountBeforeMinor: p.amountMinor, amountLeftMinor: p.amountMinor - p.take, partEntryId: partId, amountTakenMinor: p.take, payoutId, source: input.source }, at: now });
    }
    await trx.updateTable("earnings_entries").set({ payout_id: payoutId }).where("entry_id", "in", linked).execute();
    made.push(row as PayoutRow);
  }
  return made;
}

/**
 * J8b: of the driver's unlinked "Driver paid Movera" entries dated at or after `periodEnd` (locked, oldest first), what
 * a payout that is `debtMinor` below 0 takes: whole entries while they fit, then a part of the next one. Nothing when
 * the payout is not below 0. Integer minor units only.
 */
async function paidAfterPeriod(trx: Trx, driverId: string, currency: string, periodEnd: Date, debtMinor: number): Promise<{ entryId: string; amountMinor: number; take: number; at: Date; payeeFleetId: string | null; payeeStamped: boolean }[]> {
  if (!(debtMinor > 0)) return [];
  const later = await trx
    .selectFrom("earnings_entries")
    .select(["entry_id", "amount_minor", "at", "payee_fleet_id", "payee_stamped"])
    .where("driver_id", "=", driverId)
    .where("payout_id", "is", null)
    .where("kind", "=", "paid_to_movera")
    .where("currency", "=", currency)
    .where("at", ">=", periodEnd)
    .orderBy("at")
    .orderBy("entry_id")
    .forUpdate()
    .execute();
  const out: { entryId: string; amountMinor: number; take: number; at: Date; payeeFleetId: string | null; payeeStamped: boolean }[] = [];
  let rest = debtMinor;
  for (const e of later) {
    const amountMinor = Number(e.amount_minor);
    if (rest <= 0) break;
    if (!(amountMinor > 0)) continue;
    const take = Math.min(rest, amountMinor);
    out.push({ entryId: e.entry_id, amountMinor, take, at: e.at, payeeFleetId: e.payee_fleet_id, payeeStamped: e.payee_stamped });
    rest -= take;
  }
  return out;
}

/** payoutView for a page of payouts, each with its summary (one batched read for the page). */
export async function payoutViews(ex: Executor, rows: readonly PayoutRow[], viewer: "admin" | "driver", dueLocal: string | null = null, dayShown: (zoneId: string | null) => Promise<boolean> = async () => true) {
  const summaries = await payoutSummaries(ex, rows, viewer);
  // v0.18.209 (moveraCredit.payoutParts.frozen): a paid payout's frozen rows, else read live (entries never move).
  const live = await moveraPartsOf(ex, rows.filter((r) => frozenPartsOf(r) === undefined).map((r) => r.payout_id));
  // v0.18.225 (driverPayoutDetails.breakdown): moveraGets is the viewer's Payout.summary.moveraGets.
  const details = await payoutDetails(ex, rows, viewer, (id) => summaries.get(id)?.moveraGets);
  // v0.18.332 (driverBankDetails.review.adminViews): the bank of the one each payout pays, one read for the page.
  const banks = viewer === "admin" ? await payeeBanks(ex, rows.map((r) => r.payout_id)) : undefined;
  // v0.18.332 (driverBankDetails.review.waitingPayouts): the driver reads whose money a week that waits is.
  const payees = viewer === "driver" ? await payeesOf(ex, rows.filter((r) => r.status !== "paid").map((r) => r.payout_id)) : undefined;
  const due = new Map<string, string | null>();
  for (const row of rows) due.set(row.payout_id, dueLocal !== null && row.status !== "paid" && (await dayShown(row.zone_id)) ? dueLocal : null);
  return rows.map((row) => {
    const bankReview = banks?.get(row.payout_id);
    const payee = payees?.get(row.payout_id);
    return { ...payoutView(row, viewer, summaries.get(row.payout_id), frozenPartsOf(row) ?? live.get(row.payout_id), details.get(row.payout_id), due.get(row.payout_id)), ...(bankReview ? { bankReview } : {}), ...(payee ? { payee } : {}) };
  });
}

/** The first payout of makePayouts (kept for callers that make one period of one currency). */
export async function makePayout(trx: Trx, input: Parameters<typeof makePayouts>[1], now: Date): Promise<PayoutRow | null> {
  return (await makePayouts(trx, input, now))[0] ?? null;
}

/** Monday 00:00 of the week that holds `at`, in the time zone. */
export async function weekStart(ex: Executor, at: Date, timeZone: string): Promise<Date> {
  const row = await sql<{ start: Date }>`SELECT (date_trunc('week', ${at}::timestamptz AT TIME ZONE ${timeZone}) AT TIME ZONE ${timeZone}) AS start`.execute(ex);
  return row.rows[0]!.start;
}

/* ---------------------------------------------------------------- the payout schedule (v0.18.13, owner G10-2) */

export type PayoutSchedule = { frequency: "weekly" | "every_2_weeks"; day: string; time: string };
type ScheduleSpec = { default: PayoutSchedule; countryTimeZones: Record<string, string>; anchorWeek: string };
const SCHEDULE = (contract as unknown as { payouts: { schedule: ScheduleSpec } }).payouts.schedule;
const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** CountryRules.payoutSchedule of a country standard, with the default (weekly, Monday, 08:00). */
export function payoutScheduleOf(doc: { payoutSchedule?: Partial<PayoutSchedule> } | null | undefined): PayoutSchedule {
  const p = doc?.payoutSchedule ?? {};
  return {
    frequency: p.frequency === "weekly" || p.frequency === "every_2_weeks" ? p.frequency : SCHEDULE.default.frequency,
    day: typeof p.day === "string" && DAYS.includes(p.day) ? p.day : SCHEDULE.default.day,
    time: typeof p.time === "string" && TIME.test(p.time) ? p.time : SCHEDULE.default.time,
  };
}

/** The time zone of a payout: the driver's first zone, else his country's (never Sweden's for a French driver). */
export const countryTimeZone = (country: string | null | undefined): string | null => (country ? SCHEDULE.countryTimeZones[country] ?? null : null);

/**
 * The period [start, end) that holds `at` for a schedule, in the time zone: periods start on the schedule's day and
 * time; every_2_weeks periods start on even weeks counted from the anchor week (2026-01-05).
 */
export async function periodOf(ex: Executor, at: Date, timeZone: string, schedule: PayoutSchedule): Promise<{ start: Date; end: Date }> {
  const [hh, mm] = schedule.time.split(":").map(Number) as [number, number];
  const offset = `${DAYS.indexOf(schedule.day)} days ${hh} hours ${mm} minutes`;
  const weeks = schedule.frequency === "every_2_weeks" ? 2 : 1;
  const row = await sql<{ start: Date; end: Date }>`
    WITH b AS (
      SELECT date_trunc('week', (${at}::timestamptz AT TIME ZONE ${timeZone}) - ${offset}::interval) AS wk),
    p AS (
      SELECT CASE WHEN ${weeks}::int = 2 AND mod(((extract(epoch FROM (wk - ${SCHEDULE.anchorWeek}::timestamp)) / 604800)::bigint % 2 + 2), 2) = 1
                  THEN wk - interval '1 week' ELSE wk END + ${offset}::interval AS local_start FROM b)
    SELECT (local_start AT TIME ZONE ${timeZone}) AS start, ((local_start + make_interval(weeks => ${weeks}::int)) AT TIME ZONE ${timeZone}) AS end FROM p`.execute(ex);
  return { start: new Date(row.rows[0]!.start), end: new Date(row.rows[0]!.end) };
}

/**
 * The payout pass (S4 0.14a, owner W1 Q69: one payout job, the hourly payout timer of jobs/payouts.ts, one driver per
 * transaction there; the admin's payout time is kept within the hour): for every driver with unpaid entries in a
 * period that has ended (the country's schedule, the local time of his first zone or his country), the payouts of that
 * period, one per currency. Safe to run again: paid entries are never taken twice.
 */
export async function closePeriods(trx: Trx, now: Date): Promise<number> {
  return (await closePeriodsBatch(trx, now)).made;
}

/** Stress T-A follow-up: drivers per payout batch of the hourly job (one transaction never pays a whole backlog). */
export const PAYOUT_BATCH_DRIVERS = 200;

/** A driver with unpaid entries, as the payout pass reads him. */
export type PayoutDriverRow = { driver_id: string; time_zone: string | null; country: string | null; first_at: Date };
/** The countries' schedules and payout modes read during one pass (config_live once per country). */
export type PayoutScheduleCache = { schedules: Map<string, PayoutSchedule>; manual: Map<string, boolean> };
export const newPayoutScheduleCache = (): PayoutScheduleCache => ({ schedules: new Map(), manual: new Map() });

/**
 * The drivers with unpaid entries (not on hold), in driver_id order: at most `maxDrivers` after `after`, or only
 * `driverId` (0.14a: one driver's own payout step).
 */
export async function payoutDrivers(ex: Executor, options: { after?: string | null; maxDrivers?: number; driverId?: string } = {}): Promise<PayoutDriverRow[]> {
  const limit = options.maxDrivers;
  const rows = await sql<PayoutDriverRow>`
    SELECT e.driver_id, z.time_zone, coalesce(z.country, d.country) AS country, min(e.at) AS first_at
      FROM earnings_entries e
      JOIN drivers d ON d.driver_id = e.driver_id
      LEFT JOIN zones z ON z.zone_id = d.zone_ids[1]
     WHERE e.payout_id IS NULL
       AND d.payout_hold_at IS NULL -- v0.18.39 A2 (owner Q4): a held driver is paid after release
       ${options.after ? sql`AND e.driver_id > ${options.after}` : sql``}
       ${options.driverId !== undefined ? sql`AND e.driver_id = ${options.driverId}` : sql``}
     GROUP BY e.driver_id, z.time_zone, coalesce(z.country, d.country)
     ORDER BY 1
     ${limit !== undefined ? sql`LIMIT ${limit}` : sql``}`.execute(ex);
  return rows.rows;
}

/** The driver's time zone, schedule and manual mode, and his first unpaid period (from the oldest unpaid entry on). */
async function firstUnpaidPeriod(ex: Executor, row: PayoutDriverRow, cache: PayoutScheduleCache) {
  const timeZone = row.time_zone ?? countryTimeZone(row.country) ?? SCHEDULE.countryTimeZones["SE"]!;
  const key = row.country ?? "";
  if (!cache.schedules.has(key)) {
    const live = row.country ? await ex.selectFrom("config_live").select("document").where("doc", "=", "country_rules").where("zone_id", "=", standardKey(row.country)).executeTakeFirst() : undefined;
    cache.schedules.set(key, payoutScheduleOf(live?.document as { payoutSchedule?: Partial<PayoutSchedule> } | undefined));
    cache.manual.set(key, (live?.document as { payoutMode?: unknown } | undefined)?.payoutMode === "manual");
  }
  const schedule = cache.schedules.get(key)!;
  // Checker 4: an entry that came in late for a period already paid goes into the next open period (never stuck):
  // periods start after the driver's last weekly payout.
  const last = await ex.selectFrom("payouts").select((eb) => eb.fn.max("period_end").as("end")).where("driver_id", "=", row.driver_id).where("source", "=", "weekly").executeTakeFirst();
  const lastEnd = last?.end ? new Date(last.end as unknown as string) : null;
  const firstAt = new Date(row.first_at);
  const found = await periodOf(ex, lastEnd && lastEnd > firstAt ? lastEnd : firstAt, timeZone, schedule);
  // Fable money check 2026-12-29 fault 7 (contract.json#payouts.schedule.rhythmChange): after a rhythm change (weekly ->
  // every 2 weeks) the period holding the last payout's end starts before it, on the same day as that payout, and
  // payouts_weekly_once kept its rides out of every payout. The first new period starts where the last payout ended.
  const period = lastEnd && found.start < lastEnd && found.end > lastEnd ? { start: lastEnd, end: found.end } : found;
  const entriesFrom: Date | undefined = lastEnd && lastEnd > firstAt ? new Date(0) : undefined;
  return { timeZone, schedule, manual: cache.manual.get(key) === true, period, entriesFrom };
}

/** 0.14a: whether the driver has a period that ended by `now` (read only; the payout timer books his step then). */
export async function payoutDue(ex: Executor, row: PayoutDriverRow, now: Date, cache: PayoutScheduleCache): Promise<boolean> {
  return (await firstUnpaidPeriod(ex, row, cache)).period.end.getTime() <= now.getTime();
}

/**
 * J8b (lock order: driver → his entries → payouts, as createPayout and driverPaidMovera): the driver's row lock for his
 * payout step, so the step and a "Driver paid Movera" click never run at the same moment: the step sees the click's
 * entry, or the click sees the step's payout. FOR KEY SHARE (round 2, supervisor SF4): it is refused only by the FOR
 * UPDATE of the click, Create payout and hold; a trip end that adds an entry and a plain update of his row never wait.
 * Two steps for one driver are kept apart by his entries' row locks and payouts_weekly_once, as before.
 * Returns false when his payouts are paused (read under the lock; payoutHold) or he is gone.
 */
export async function lockPayoutDriver(trx: Trx, driverId: string, now: Date): Promise<boolean> {
  const driver = await trx.selectFrom("drivers").select(["payout_hold_at"]).where("driver_id", "=", driverId).forKeyShare().executeTakeFirst();
  // v0.18.226 (contract.json#payoutHold.bankChange.payable): a running bank change pause holds his payouts too.
  return driver !== undefined && driver.payout_hold_at === null && (await runningBankHold(trx, driverId, now)) === undefined;
}

/** The moments a stay in a company began or ended for this driver (left stays, and the current one of a member who is not its owner). */
async function stayCuts(ex: Executor, driverId: string): Promise<number[]> {
  const out = new Set<number>();
  for (const s of await leftStaysOf(ex, driverId)) {
    out.add(s.at.getTime());
    if (s.joinedAt) out.add(s.joinedAt.getTime());
  }
  const d = await ex.selectFrom("drivers").select("fleet_linked_at").where("driver_id", "=", driverId).executeTakeFirst();
  if (d?.fleet_linked_at && (await isCompanyMember(ex, driverId))) out.add(new Date(d.fleet_linked_at).getTime());
  return [...out].sort((a, b) => a - b);
}

/**
 * Release 1a (supervisor NO on #486, leading 2026-12-23 08:53): entries are stamped, payouts are NOT split yet. The
 * split needs one weekly payout per payee (index payouts_weekly_once_payee), which comes with release 1b, when no older
 * server runs beside it any more. Until then this stays false; the readers below already understand a split payout.
 */
export const SPLIT_BY_PAYEE = false;

/** One driver's payouts: every ended period from the oldest unpaid entry on. Returns the payouts made. */
export async function closeDriverPeriods(trx: Trx, row: PayoutDriverRow, now: Date, cache: PayoutScheduleCache = newPayoutScheduleCache()): Promise<number> {
  if (!(await lockPayoutDriver(trx, row.driver_id, now))) return 0;
  const first = await firstUnpaidPeriod(trx, row, cache);
  let { period, entriesFrom } = first;
  let made = 0;
  const cuts = await stayCuts(trx, row.driver_id);
  while (period.end.getTime() <= now.getTime()) {
    // L NO on 591a3784: a leaving or a joining inside the period cuts it there, so the company's money and the driver's
    // own are never in one weekly payout (each part has its own period_start: payouts_weekly_once keeps one per part).
    const inside = cuts.filter((c) => c > period.start.getTime() && c < period.end.getTime());
    const bounds = [period.start.getTime(), ...inside, period.end.getTime()];
    for (let i = 0; i + 1 < bounds.length; i++) {
      made += (await makePayouts(trx, { driverId: row.driver_id, from: new Date(bounds[i]!), to: new Date(bounds[i + 1]!), source: "weekly", by: null, ...(entriesFrom && i === 0 ? { entriesFrom } : {}), ...(first.manual ? { waitForApproval: true } : {}) }, now)).length;
    }
    entriesFrom = undefined;
    period = await periodOf(trx, period.end, first.timeZone, first.schedule);
  }
  return made;
}

/**
 * closePeriods for at most `maxDrivers` drivers after `after` (driver_id order), in the caller's transaction. Returns
 * the payouts made and the last driver taken when more may follow (null = the list is done). The job does not use it
 * (0.14a: the payout timer gives each driver his own transaction); kept for one-transaction callers and tests.
 */
export async function closePeriodsBatch(trx: Trx, now: Date, options: { after?: string | null; maxDrivers?: number } = {}): Promise<{ made: number; next: string | null }> {
  const rows = await payoutDrivers(trx, options);
  const cache = newPayoutScheduleCache();
  let made = 0;
  for (const row of rows) made += await closeDriverPeriods(trx, row, now, cache);
  const limit = options.maxDrivers;
  const next = limit !== undefined && rows.length >= limit ? rows.at(-1)!.driver_id : null;
  return { made, next };
}

/** Kept name for the jobs (v0.9.0): the schedule now comes from the country (closePeriods). */
export const closeWeeks = closePeriods;

const SELECT_PAYOUT = ["payouts.payout_id", "payouts.driver_id", "payouts.zone_id", "payouts.currency", "payouts.amount_minor", "payouts.lines", "payouts.trip_count", "payouts.source", "payouts.status", "payouts.period_start", "payouts.period_end", "payouts.note", "payouts.created_at", "payouts.paid_at", "payouts.paid_by", "payouts.paid_summary", "payouts.payee_fleet_id", "payouts.payee_split", "payouts.settled_debt_minor", "drivers.first_name", "drivers.last_name"] as const;

/** The payouts this admin may read (his zones; a Super admin all): the list and one payout by its id. */
function payoutsFor(ex: Executor, who: Principal) {
  const q = ex.selectFrom("payouts").innerJoin("drivers", "drivers.driver_id", "payouts.driver_id").select(SELECT_PAYOUT);
  const zones = zonesOf(who);
  // A payout without a zone follows its driver's first zone; a driver without one is for the all-zones admins.
  return zones ? q.where(sql<boolean>`coalesce(payouts.zone_id, drivers.zone_ids[1]) = ANY(${sql.val(zones)}::text[])`) : q;
}

/** v0.18.312 (contract.json#payoutById): GET /admin/payouts/{payoutId}, the list's row. Unknown and outside the admin's zones: the same 404. */
export async function onePayout(ex: Executor, who: Principal, payoutId: string) {
  const row = await payoutsFor(ex, who).where("payouts.payout_id", "=", payoutId).executeTakeFirst();
  if (row === undefined) throw notFound("No such payout.", "payout_not_found");
  return (await payoutViews(ex, [row as PayoutRow], "admin"))[0]!;
}

export async function listPayouts(ex: Executor, who: Principal, input: { cursor?: string; limit: number; status?: string[]; driverId?: string; from?: string; to?: string; total?: boolean }) {
  let q = payoutsFor(ex, who);
  const statuses = (input.status ?? []).filter((s) => s === "pending" || s === "pending_approval" || s === "paid") as ("pending" | "pending_approval" | "paid")[];
  // A status the server never gives (failed, held) matches nothing.
  if (input.status?.length) q = statuses.length ? q.where("payouts.status", "in", statuses) : q.where(sql<boolean>`false`);
  if (input.driverId) q = q.where("payouts.driver_id", "=", input.driverId);
  if (input.from) q = q.where("payouts.period_end", ">", new Date(input.from));
  if (input.to) q = q.where("payouts.period_start", "<", new Date(input.to));
  // L78-S (v0.18.78 adminListFilters.total).
  const filtered = q;
  if (input.cursor) {
    const c = readCursor(input.cursor);
    q = q.where(sql<boolean>`(payouts.created_at, payouts.payout_id) < (${c.at}, ${c.id})`);
  }
  const reading = q.orderBy("payouts.created_at", "desc").orderBy("payouts.payout_id", "desc").limit(input.limit + 1).execute();
  // The page asked first; the count follows it (L78-S, listTotal.ts).
  const counting = firstPageTotal(ex, filtered, input);
  const rows = await reading;
  const page = rows.slice(0, input.limit);
  const last = page[page.length - 1];
  return withTotal({ items: await payoutViews(ex, page as PayoutRow[], "admin"), nextCursor: rows.length > input.limit && last ? cursorOf(last.created_at, last.payout_id) : null }, await totalAfterPage(counting));
}

/**
 * v0.18.94 job A5 / BQ-M13 (contract.json#payouts.schedule.nextPayout; owner G10-2 "Admin sets day and time" … "driver
 * app shows next payout", Rules decisions/driver-g10.md:6): when the driver's next payout is made — the end of his period
 * that holds `now` (his country's schedule, his first zone's time zone else his country's, as the payout job). Null while
 * his payouts are paused (no scheduled payout is made then) or he is unknown. zoneId: the zone that payout gets (createPayout).
 */
export async function nextPayoutOf(ex: Executor, driverId: string, now: Date): Promise<{ nextPayoutAt: string; nextPayoutLocal: string; nextPayoutTimeZone: string; zoneId: string | null } | null> {
  const row = await ex
    .selectFrom("drivers as d")
    .leftJoin("zones as z", (j) => j.on(sql<boolean>`z.zone_id = d.zone_ids[1]`))
    .select([sql<string | null>`z.time_zone`.as("time_zone"), sql<string | null>`coalesce(z.country, d.country)`.as("country"), "d.payout_hold_at", sql<string | null>`d.zone_ids[1]`.as("first_zone")])
    .where("d.driver_id", "=", driverId)
    .executeTakeFirst();
  if (row === undefined || row.payout_hold_at !== null) return null;
  // v0.18.226 (payoutHold.bankChange): no scheduled payout while a bank change pause runs (the app shows the pause).
  if (await runningBankHold(ex, driverId, now)) return null;
  // Company stop: nothing is sent to a company's driver who is not its owner, so no date is promised.
  if (await isCompanyMember(ex, driverId)) return null;
  // v0.18.332 (driverBankDetails.approvedBank.payoutDay): no date before the bank is approved.
  if (!(await isBankApproved(ex, driverId))) return null;
  const timeZone = row.time_zone ?? countryTimeZone(row.country) ?? SCHEDULE.countryTimeZones["SE"]!;
  const live = row.country ? await ex.selectFrom("config_live").select("document").where("doc", "=", "country_rules").where("zone_id", "=", standardKey(row.country)).executeTakeFirst() : undefined;
  const { end } = await periodOf(ex, now, timeZone, payoutScheduleOf(live?.document as { payoutSchedule?: Partial<PayoutSchedule> } | undefined));
  const local = await sql<{ local: string }>`SELECT to_char(${end}::timestamptz AT TIME ZONE ${timeZone}, 'YYYY-MM-DD"T"HH24:MI') AS local`.execute(ex);
  return { nextPayoutAt: end.toISOString(), nextPayoutLocal: local.rows[0]!.local, nextPayoutTimeZone: timeZone, zoneId: row.first_zone };
}

/**
 * v0.18.300 (contract.json#bankPayouts.payoutDay): may a day be shown for a payout of `zoneId`? Not while the zone's bank payouts switch holds it back
 * for this driver: one with an ACTIVE payout account. Any other driver, and everyone in a typed zone, is paid by hand and keeps the day. No zone: the driver's
 * first zone now.
 */
async function payoutDayRule(ex: Executor, driverId: string): Promise<(zoneId: string | null) => Promise<boolean>> {
  const account = await ex.selectFrom("driver_payout_accounts as a").innerJoin("drivers as d", "d.driver_id", "a.driver_id").select(["a.status", sql<string | null>`d.zone_ids[1]`.as("first_zone")]).where("a.driver_id", "=", driverId).executeTakeFirst();
  if (account?.status !== "active") return async () => true;
  const known = new Map<string | null, boolean>();
  return async (own) => {
    const zoneId = own ?? account.first_zone;
    if (!known.has(zoneId)) known.set(zoneId, await payoutDayInZone(ex, zoneId));
    return known.get(zoneId)!;
  };
}

/** GET /driver/payouts: the driver's own payouts, totals only; v0.18.94 (A5) with his next payout moment. */
export async function driverPayouts(ex: Executor, driverId: string, input: { cursor?: string; limit: number; from?: string; to?: string }, now: Date = new Date()) {
  let q = ex.selectFrom("payouts").selectAll().where("driver_id", "=", driverId);
  if (input.from) q = q.where("period_end", ">", new Date(input.from));
  if (input.to) q = q.where("period_start", "<", new Date(input.to));
  if (input.cursor) {
    const c = readCursor(input.cursor);
    q = q.where(sql<boolean>`(created_at, payout_id) < (${c.at}, ${c.id})`);
  }
  const rows = await q.orderBy("created_at", "desc").orderBy("payout_id", "desc").limit(input.limit + 1).execute();
  const page = rows.slice(0, input.limit);
  const last = page[page.length - 1];
  const next = await nextPayoutOf(ex, driverId, now);
  const dayShown = await payoutDayRule(ex, driverId);
  const { zoneId, ...day } = next ?? { zoneId: null };
  return { items: await payoutViews(ex, page as PayoutRow[], "driver", next?.nextPayoutLocal ?? null, dayShown), nextCursor: rows.length > input.limit && last ? cursorOf(last.created_at, last.payout_id) : null, ...(next && (await dayShown(zoneId)) ? day : {}) };
}

/**
 * GET /driver/payouts/week?periodStart= (v0.18.225, contract.json#driverPayoutDetails.weekRead): his payout whose period
 * starts at that instant, the same view as one item of GET /driver/payouts. Two currencies that week: `currency` picks
 * one, else the newest. None: 404 payout_not_found.
 */
export async function driverPayoutWeek(ex: Executor, driverId: string, input: { periodStart: string; currency?: string }, now: Date = new Date()) {
  let q = ex.selectFrom("payouts").selectAll().where("driver_id", "=", driverId).where("period_start", "=", new Date(input.periodStart));
  if (input.currency) q = q.where("currency", "=", input.currency);
  const row = await q.orderBy("created_at", "desc").orderBy("payout_id", "desc").limit(1).executeTakeFirst();
  if (row === undefined) throw notFound("No payout for that week.", "payout_not_found");
  const next = await nextPayoutOf(ex, driverId, now);
  return (await payoutViews(ex, [row as PayoutRow], "driver", next?.nextPayoutLocal ?? null, await payoutDayRule(ex, driverId)))[0]!;
}

async function payoutForAdmin(ex: Executor, who: Principal, payoutId: string, lock = false): Promise<PayoutRow> {
  let q = ex.selectFrom("payouts").innerJoin("drivers", "drivers.driver_id", "payouts.driver_id").select(SELECT_PAYOUT).where("payouts.payout_id", "=", payoutId);
  if (lock) q = q.forUpdate("payouts");
  const row = await q.executeTakeFirst();
  if (row === undefined) throw notFound("No such payout.", "payout_not_found");
  // A payout without a zone follows its driver's first zone (bankPayouts.noZone).
  assertCoversDriver(who, row.zone_id ?? (await ex.selectFrom("drivers").select("zone_ids").where("driver_id", "=", row.driver_id).executeTakeFirst())?.zone_ids[0]);
  return row as PayoutRow;
}

/** POST /admin/payouts: Create payout by hand for a driver and a date range (owner, 2026-10-27). */
export async function createPayout(trx: Trx, who: Principal, body: { driverId: string; from: string; to: string; note?: string }, now: Date, check?: (made: PayoutRow[]) => void) {
  const typedFrom = new Date(body.from);
  const typedTo = new Date(body.to);
  if (!(typedFrom < typedTo)) throw badRequest("from must be before to.", "invalid_range");
  if (typedTo.getTime() > now.getTime()) throw badRequest("A payout can only cover time that has passed.", "range_in_future");
  const driver = await trx.selectFrom("drivers").select(["driver_id", "zone_ids"]).where("driver_id", "=", body.driverId).forUpdate().executeTakeFirst();
  if (driver === undefined) throw notFound("No such driver.", "driver_not_found");
  const zone = driver.zone_ids[0];
  assertCoversDriver(who, zone);
  // A driver paused because they left a company: the payout covers only the time in it (companyStop.ts).
  const { from, to } = await insideCompany(trx, body.driverId, typedFrom, typedTo);
  // v0.18.13 (audit M1): one payout per currency; the answer is the first, every one is in the audit.
  const all = await makePayouts(trx, { driverId: body.driverId, from, to, source: "manual", by: who.subjectId, ...(body.note ? { note: body.note } : {}) }, now);
  check?.(all); // throws when these are not the payouts a second admin approved (moneyApprovals.ts)
  const made = all[0];
  if (made === undefined) throw new ApiError("invalid_transition", "Nothing to pay in this period: every trip is already in a payout.", { reason: "nothing_to_pay" });
  for (const p of all) await audit(trx, { adminId: who.subjectId, action: "payout.create", targetType: "payout", targetId: p.payout_id, zoneId: p.zone_id, detail: { driverId: body.driverId, from: body.from, to: body.to, ...(from > typedFrom ? { usedFrom: from.toISOString() } : {}), ...(to < typedTo ? { usedTo: to.toISOString() } : {}), currency: p.currency, amountMinor: Number(p.amount_minor), ...(body.note ? { note: body.note } : {}) }, at: now });
  return (await payoutViews(trx, [await payoutForAdmin(trx, who, made.payout_id)], "admin"))[0]!;
}

/** POST /admin/payouts/{payoutId}/paid: Mark as paid. */
export async function markPayoutPaid(trx: Trx, who: Principal, payoutId: string, body: { note?: string; reason?: string; confirmBankHold?: boolean }, now: Date) {
  // J8b round 2 (supervisor SF2; lock order driver → payouts, as "Driver paid Movera", Create payout and the payout
  // step): his driver row first. The payout row is written twice here (paid, then the frozen summary), and the second
  // write takes a key share on his driver row by the foreign key: with the payout locked first, this and a "Driver paid
  // Movera" click on the same payout deadlocked. FOR KEY SHARE is that same lock, taken up front; the click's FOR UPDATE
  // waits for it (and this waits for the click), nothing else does.
  // v0.18.332: also the row of the one who is paid (a company's owner), so a change of that bank's state waits too.
  const { rows: people } = await sql<{ driver_id: string; payee: string | null }>`SELECT driver_id, ${payeeOfPayoutSql(sql`${payoutId}`)} AS payee FROM payouts WHERE payout_id = ${payoutId}`.execute(trx);
  if (people[0]) await trx.selectFrom("drivers").select("driver_id").where("driver_id", "in", [people[0].driver_id, ...(people[0].payee ? [people[0].payee] : [])]).orderBy("driver_id").forKeyShare().execute();
  const row = await payoutForAdmin(trx, who, payoutId, true);
  if (row.status === "paid") throw new ApiError("invalid_transition", "This payout is already paid.", { reason: "already_paid" });
  if (row.status === "pending_approval") throw new ApiError("conflict", "This payout's run is not approved yet.", { reason: "run_not_approved" });
  // Fable money check 2026-12-29 fault 2 (contract.json#priceDisplay.payoutSummary.markPaidBelowZero): Mark as paid is for money
  // Movera sends. Below 0 the driver owes Movera: only "Driver paid Movera" settles it (amount, reason, entries).
  if (Number(row.amount_minor) < 0) throw new ApiError("conflict", "This driver owes Movera on this payout. Use \"Driver paid Movera\" with the amount received.", { reason: "payout_below_zero" });
  // Company stop (companyStop.ts): the money of a company's driver goes to the company, never marked paid to the driver.
  // A payout from before they joined is their own. One of 0 or less sends the driver nothing (they owe Movera): closed as before.
  // L-COMPANY-PAY release 1 (0230): a split payout of a company is the company's for good. While the driver is a member
  // it waits as today; once they left, it is closed only as paid to that company outside (reason, company in the audit,
  // no notice), never as sent to the driver. Sending to a company is not built yet.
  const splitCompany = row.payee_split === true && row.payee_fleet_id ? row.payee_fleet_id : null;
  const stopMessage = "This driver drives for a company and is not its owner: the money goes to the company, so the payout waits.";
  if (Number(row.amount_minor) > 0) {
    if (splitCompany === null) await refuseCompanyPayout(trx, payoutId, stopMessage);
    else if (await isCompanyMember(trx, row.driver_id)) throw new ApiError("conflict", stopMessage, { reason: COMPANY_STOP_REASON });
  }
  // Only while the bank of the one who is paid is approved (drivers/bankApproved.ts): the driver's, or the company owner's.
  const outside = Number(row.amount_minor) > 0 ? (splitCompany !== null ? await splitCompanyOf(trx, splitCompany) : await companyOfPayout(trx, row)) : null;
  if (Number(row.amount_minor) > 0 && (await isBankStopped(trx, payoutId))) throw new ApiError("conflict", `${outside ? "The company owner's" : "This driver's"} bank is not approved, so the payout waits.`, { reason: "bank_not_approved" });
  // v0.18.223 (Fable 2026-12-14, 3): a payout Stripe Connect pays (a transfer made, or the driver's account active) is
  // never marked paid by hand too.
  // Fable security H1 (contract.json#cardPayments.transferRefused): a transfer Stripe refused may be closed by the
  // admin with a required reason (paid another way); the outbox row is closed in this transaction, so the card job never
  // sends it after. A transfer being sent right now (lease live) or never refused stays 409.
  // v0.18.226 (contract.json#payoutHold.bankChange.markPaidByHand): while a bank change pause runs, paying by hand
  // needs the admin's explicit confirmBankHold (409 bank_hold_active otherwise; nothing changes).
  const bankHold = await runningBankHold(trx, row.driver_id, now);
  if (bankHold && body.confirmBankHold !== true) throw new ApiError("conflict", "This driver changed bank account recently and payouts are paused. Confirm to mark it paid anyway.", { reason: "bank_hold_active", details: [`until:${bankHold.until.toISOString()}`, `newLast4:${bankHold.new_last4}`, ...(bankHold.old_last4 ? [`oldLast4:${bankHold.old_last4}`] : [])] });
  // Company stop (Fable 1): their payouts are paused because they left a company with money there. An admin who paid the
  // company outside closes the payout by hand, with a reason, also when the driver's Stripe account is active.
  // details ["company"]: the admin page asks how the company was paid, not about a transfer Stripe refused.
  if (outside && !body.reason) throw new ApiError("invalid_request", "This driver left a company with money earned there: write how the company was paid.", { reason: "reason_required", details: ["company"] });
  // v0.18.300 (contract.json#bankPayouts.byHand; the owner: "manual or automatic"): while the switch is off for this payout
  // the card job sends nothing for it, so an active account does not refuse the payment by hand; and a transfer that was
  // claimed but that Stripe does not have (askBeforePaidByHand) is closed with a reason. One that Stripe made still refuses.
  // The payout is locked above, and the card job claims under the same lock: one pays.
  // v0.18.281 (contract.json#driverBankDetails.beforeTyped.oneWayOnly): the same in a zone whose drivers type their bank.
  const jobPays = await cardJobPaysPayout(trx, payoutId);
  const closedTransfer = await closeRefusedTransfer(trx, who, payoutId, body.reason, now, outside !== null || !jobPays);
  const accountPays = !outside && jobPays;
  if (!closedTransfer && (await cardPaysPayout(trx, payoutId, accountPays ? row.driver_id : null))) throw new ApiError("conflict", "This payout is paid by card transfer (Stripe Connect).", { reason: "paid_by_card_transfer" });
  // Owner 2026-12-29 (fault 6 "Yes, add them", contract.json#debtModel.driverOwesNetting): a payout above 0 of his own
  // money, paid by hand, first settles his open payouts below 0 (the same as the card transfer, connect.ts planOf), in
  // this transaction, written as "Driver paid Movera" entries linked to them; only the rest is sent.
  // Payout.settledAgainstDebt says how much.
  let settled = 0;
  if (Number(row.amount_minor) > 0 && !outside && !row.payee_fleet_id) {
    settled = Math.min(Number(row.amount_minor), await minusPayoutsOwed(trx, row.driver_id, row.currency));
    if (settled > 0) {
      // The audit's owedAfter (owedBefore − settled) is what he owes after this click: this payout is already set
      // against his debt in owedByDriver, so the debt it settles does not change that number.
      const owedBefore = ((await owedByDriver(trx, [row.driver_id], row.currency)).get(row.driver_id) ?? 0) + settled;
      await recordPaidToMovera(trx, { adminId: who.subjectId, driverId: row.driver_id, zone: row.zone_id, currency: row.currency, amountMinor: settled, owedBefore, reason: `Settled from payout ${payoutId}`, action: "payout.settled_debt" }, now);
    }
  }
  await trx.updateTable("payouts").set({ status: "paid", paid_at: now, paid_by: who.subjectId, ...(settled > 0 ? { settled_debt_minor: settled } : {}), ...(body.note ? { note: body.note } : {}) }).where("payout_id", "=", payoutId).execute();
  // v0.18.95 BQ-M26 (payoutSummary.frozenWhenPaid): the numbers at this moment are the payout's numbers from now on.
  await freezePayoutSummary(trx, row);
  await audit(trx, { adminId: who.subjectId, action: "payout.paid", targetType: "payout", targetId: payoutId, zoneId: row.zone_id, detail: { ...(body.note ? { note: body.note } : {}), ...(outside ? { paidOutsideToCompany: outside.name ?? "?", fleetId: outside.fleetId } : {}), ...(closedTransfer || outside ? { reason: body.reason } : {}), ...(closedTransfer ? { closedTransfer } : {}), ...(bankHold ? { bankHoldActive: true, bankHoldUntil: bankHold.until.toISOString() } : {}), ...(settled > 0 ? { settledAgainstDebt: { amountMinor: settled, currency: row.currency } } : {}) }, at: now });
  // v0.18.202 step 4c (contract.json#driverNoticeGroups.payoutSent): the driver is told, in this transaction (push after commit).
  // Nothing was sent to a driver whose company was paid: no notice.
  if (!outside) await payoutSentNotice(trx, { ...row, amount_minor: Number(row.amount_minor) - settled }, now);
  return (await payoutViews(trx, [await payoutForAdmin(trx, who, payoutId)], "admin"))[0]!;
}

/**
 * v0.18.39 A2 (owner build-spec Q4, contract.json#payoutHold): POST /admin/drivers/{driverId}/payout-hold. Pauses or
 * releases one driver's scheduled payouts; on release the next run pays every ended period he missed.
 */
export async function holdDriverPayouts(trx: Trx, who: Principal, driverId: string, body: { held: boolean; reason: string }, now: Date) {
  const driver = await trx.selectFrom("drivers").select(["driver_id", "zone_ids", "payout_hold_at"]).where("driver_id", "=", driverId).forUpdate().executeTakeFirst();
  if (driver === undefined) throw notFound("No such driver.", "driver_not_found");
  const zone = driver.zone_ids[0];
  assertCoversDriver(who, zone);
  if (body.held === (driver.payout_hold_at !== null)) throw new ApiError("invalid_transition", body.held ? "This driver's payouts are already paused." : "This driver's payouts are not paused.", { reason: body.held ? "payout_already_held" : "payout_not_held" });
  await trx.updateTable("drivers").set(body.held ? { payout_hold_at: now, payout_hold_reason: body.reason, payout_hold_by: who.subjectId } : { payout_hold_at: null, payout_hold_reason: null, payout_hold_by: null }).where("driver_id", "=", driverId).execute();
  await audit(trx, { adminId: who.subjectId, action: body.held ? "payout.hold" : "payout.release", targetType: "driver", targetId: driverId, zoneId: zone ?? null, detail: { reason: body.reason }, at: now });
}

/**
 * v0.18.39 A2 (owner build-spec Q4, contract.json#payoutMode): POST /admin/payouts/runs/approve { country, periodEnd }.
 * Every pending_approval payout of that country and period inside the admin's zones becomes pending (to pay).
 * v0.18.102 BQ-V38 (contract.json#payoutMode.approveGuard; owner item 105 / Q-M8 "Refresh, approve again (Rec.)", Rules
 * decisions/session-2026-11-06.md:1119 "Movera never pays a total the admin did not see"): the admin sends what he saw
 * (expectedCount + expectedTotal per currency); under the row lock a run that no longer matches is refused with 409
 * conflict run_changed and the fresh PayoutRunCard, and nothing is approved.
 */
export type PayoutRunCard = { country: string; periodEnd: string; count: number; total: { amountMinor: number; currency: string }[] };

/** The same payouts and, per currency, the same total (no currency missing or extra). */
function sameRun(card: PayoutRunCard, expectedCount: number, expectedTotal: readonly { amountMinor: number; currency: string }[]): boolean {
  if (card.count !== expectedCount) return false;
  const seen = new Map<string, number>();
  for (const m of expectedTotal) seen.set(m.currency, (seen.get(m.currency) ?? 0) + m.amountMinor);
  if (seen.size !== card.total.length || seen.size !== expectedTotal.length) return false;
  return card.total.every((m) => seen.get(m.currency) === m.amountMinor);
}

export async function approvePayoutRun(trx: Trx, who: Principal, body: { country: string; periodEnd: string; reason: string; expectedCount?: number; expectedTotal?: { amountMinor: number; currency: string }[] }, now: Date) {
  // v0.18.39 fix job 0 (owner A2-3 "Yes, reason required"): never approved without a reason; it goes into the audit.
  if (!body.reason || !body.reason.trim()) throw new ApiError("invalid_request", "Write why you approve this run.", { reason: "reason_required" });
  // BQ-V38: never approved blind (an admin older than v0.18.102 sends no total).
  if (typeof body.expectedCount !== "number" || !Array.isArray(body.expectedTotal)) throw new ApiError("invalid_request", "Approve the run with the count and total you saw.", { reason: "expected_total_required" });
  const periodEnd = new Date(body.periodEnd);
  const rows = await trx
    .selectFrom("payouts as p")
    .innerJoin("drivers as d", "d.driver_id", "p.driver_id")
    // A payout without a zone follows its driver's first zone, as in the list (payoutsFor).
    .leftJoin("zones as z", (j) => j.on(sql<boolean>`z.zone_id = coalesce(p.zone_id, d.zone_ids[1])`))
    .select(["p.payout_id", sql<string | null>`coalesce(p.zone_id, d.zone_ids[1])`.as("of_zone"), "p.currency", "p.amount_minor"])
    .where("p.status", "=", "pending_approval")
    .where("p.period_end", "=", periodEnd)
    .where(sql<boolean>`coalesce(z.country, d.country) = ${body.country}`)
    .forUpdate("p")
    .execute();
  const mine = rows.filter((r) => r.of_zone === null ? who.zones.includes("*") : adminCoversZone(who, r.of_zone));
  if (rows.length === 0) throw new ApiError("invalid_transition", "No payout of this run waits for approval.", { reason: "nothing_to_approve" });
  if (mine.length === 0) throw new ApiError("forbidden", "This run is outside your zones.", { reason: "zone_out_of_scope" });
  const totals = new Map<string, number>();
  for (const r of mine) totals.set(r.currency, (totals.get(r.currency) ?? 0) + Number(r.amount_minor));
  const total = [...totals].map(([currency, amountMinor]) => ({ amountMinor, currency }));
  // BQ-V38: the run as it is now (under the lock) must be the run the admin saw.
  const card: PayoutRunCard = { country: body.country, periodEnd: periodEnd.toISOString(), count: mine.length, total };
  if (!sameRun(card, body.expectedCount, body.expectedTotal)) throw new ApiError("conflict", "The run changed since you looked at it. Check the new numbers and approve again.", { reason: "run_changed", projection: card });
  await trx.updateTable("payouts").set({ status: "pending", approved_at: now, approved_by: who.subjectId }).where("payout_id", "in", mine.map((r) => r.payout_id)).execute();
  await audit(trx, { adminId: who.subjectId, action: "payout.run_approve", targetType: "payout_run", targetId: `${body.country}:${periodEnd.toISOString()}`, detail: { approved: mine.length, total, reason: body.reason.trim(), expectedCount: body.expectedCount, expectedTotal: body.expectedTotal }, at: now });
  return { country: body.country, periodEnd: periodEnd.toISOString(), approved: mine.length, total };
}

type Lang = "sv" | "fr" | "en";
const PAYOUT_SENT = (contract as unknown as { driverNoticeGroups: { payoutSent: { kind: string; deepLink: string; texts: { title: Record<Lang, string>; body: Record<Lang, string> }; textsHeld: { body: Record<Lang, string> } } } }).driverNoticeGroups.payoutSent;

/** v0.18.202 step 4c: one payout_sent notice for a payout to the driver (never one of 0 or less: he owes Movera). */
export async function payoutSentNotice(trx: Trx, row: { payout_id: string; driver_id: string; amount_minor: number | string; currency: string; held_minor?: number }, now: Date): Promise<void> {
  const amount = { amountMinor: Number(row.amount_minor), currency: row.currency };
  // Fable round 4 (driverNoticeGroups.payoutSent.textsHeld): a card transfer with a part held out names that part, so
  // the notice says what reached the bank and what comes later (the same as the payout's breakdown.held).
  const held = row.held_minor && row.held_minor > 0 ? { amountMinor: row.held_minor, currency: row.currency } : null;
  if (!(amount.amountMinor > 0) && !held) return;
  const driver = await trx.selectFrom("drivers").select(TEXT_LANGUAGE).where("driver_id", "=", row.driver_id).executeTakeFirst();
  if (!driver) return;
  const lang: Lang = ownLanguage(driver.language) ?? pickNoticeLanguage(null, await personCountry(trx, "driver", row.driver_id));
  const shown = moneyShown(amount);
  const bodies = held ? PAYOUT_SENT.textsHeld.body : PAYOUT_SENT.texts.body;
  const body = Object.fromEntries(Object.entries(bodies).map(([l, b]) => [l, b.replace("{amount}", shown).replace("{held}", held ? moneyShown(held) : "")])) as Record<Lang, string>;
  await notify(trx, {
    audience: "driver", subjectId: row.driver_id, kind: PAYOUT_SENT.kind, title: PAYOUT_SENT.texts.title[lang], body: body[lang],
    deepLink: PAYOUT_SENT.deepLink.replace("{payoutId}", row.payout_id),
    data: { payoutId: row.payout_id, amount, ...(held ? { held } : {}), texts: { title: PAYOUT_SENT.texts.title, body } },
  }, now);
}

/**
 * Fable security H1: the payout's Connect transfer was refused by Stripe (op pending, refusals > 0) and Stripe,
 * asked at this click, has none (askBeforePaidByHand: the claim's result): with
 * a reason it is closed (status declined, who and why kept) and its key returned; without one, 400 reason_required. Not
 * refused, no answer, or being sent right now: null, and the usual paid_by_card_transfer rule applies.
 * `notSentToo` (the company was paid, or bank payouts are off for it): also a claim that only waits, which Stripe was asked
 * about and does not have; without a reason that one says details ["not_sent"].
 */
async function closeRefusedTransfer(trx: Trx, who: Principal, payoutId: string, reason: string | undefined, now: Date, notSentToo = false): Promise<string | null> {
  const key = `card_payout:${payoutId}`;
  const op = await trx.selectFrom("card_ops").select(["status", "refusals", "lease_until", "result"]).where("op_key", "=", key).forUpdate().executeTakeFirst();
  if (!op || op.status !== "pending" || op.result === null || !(op.refusals || notSentToo) || (op.lease_until && op.lease_until > now)) return null;
  if (await trx.selectFrom("card_transfers").select("payout_id").where("payout_id", "=", payoutId).executeTakeFirst()) return null;
  if (!reason && !op.refusals) throw new ApiError("invalid_request", "Stripe has no transfer for this payout: give the reason you mark it paid (how it was paid).", { reason: "reason_required", details: ["not_sent"] });
  if (!reason) throw badRequest("Stripe refused this payout's transfer: give the reason you mark it paid (how it was paid).", "reason_required");
  // Fable re-check: never beside a card job run (it may be sending this transfer's next try): the card job's own lock,
  // for this transaction only. Taken elsewhere = 409 card_job_running and nothing is closed.
  const got = await sql<{ ok: boolean }>`SELECT pg_try_advisory_xact_lock(hashtext(${CARD_JOB_LOCK})) AS ok`.execute(trx);
  if (got.rows[0]?.ok !== true) throw new ApiError("conflict", "Card payouts are being sent right now. Try again in a minute.", { reason: "card_job_running" });
  await solveRefusedAlert(trx, key, who.subjectId, now);
  await trx.updateTable("card_ops").set({ status: "declined", done_at: now, result: JSON.stringify({ closedBy: who.subjectId, reason }) }).where("op_key", "=", key).where("status", "=", "pending").execute();
  return key;
}

/** v0.18.223: the payout has a Stripe transfer, or its driver's Stripe Connect account is active (the card job pays it); `driverId` null = the account does not count. */
async function cardPaysPayout(ex: Executor, payoutId: string, driverId: string | null): Promise<boolean> {
  const sent = await ex.selectFrom("card_transfers").select("payout_id").where("payout_id", "=", payoutId).executeTakeFirst();
  if (sent) return true;
  // Fable 2 (SHOULD, mark-as-paid race): a transfer the card job has claimed (outbox row pending or done) is in flight,
  // even if the driver's account turned pending since: never marked paid by hand beside it.
  const claimed = await ex.selectFrom("card_ops").select("status").where("op_key", "=", `card_payout:${payoutId}`).where("status", "in", ["pending", "done"]).executeTakeFirst();
  if (claimed) return true;
  if (driverId === null) return false;
  const account = await ex.selectFrom("driver_payout_accounts").select("status").where("driver_id", "=", driverId).executeTakeFirst();
  return account?.status === "active";
}
