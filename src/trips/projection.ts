import { listHeldOf, reservationView } from "../reservations/view.js";
import { pinSourceOf } from "./pinSource.js";
import { headingView } from "./headingCheck.js";
import type { TripRow } from "../db/tripLog.js";
import { bonusFor, priorityFor } from "../dispatch/bonusScope.js";
import { tripTerms } from "./ride.js";
import { chargedSecondsAt } from "./ride/waitingClock.js";
import { contract } from "../contract/contract.js";
import { debtOf } from "../rules/commission.js";
import { moveraCommissionOf } from "./ride/moveraCommission.js";
import { cancelPreviewOf } from "./cancelPreview.js";
import { TERMINAL, type TripStatus } from "../rules/transitions.js";
import { statusTarget } from "./etaNow.js";
import { taximeterOf } from "../finance/taximeter.js";
import { cardDiscountPaid } from "../payments/cardPays.js";
import { creditShown, moveraDiscountOf } from "../finance/moveraCredit.js";
import { appPaymentMethodField, viewerPaymentMethod } from "../payments/appMethods.js";

/**
 * TripProjection (contract §2) from a trips row, per viewer: the rider never sees the driver's money
 * (driverEarnings, commission) or driver-only fare lines; the driver and admin do. One function, so every answer
 * and every realtime event of a trip has the same shape.
 */

export type Viewer = "rider" | "driver" | "admin";

const DRIVER_ONLY_LINES = new Set(["pickup_pay", "driver_bonus"]);

type Money = { amountMinor: number; currency: string };
const money = (minor: string | number | null | undefined, currency: string): Money | undefined =>
  minor === null || minor === undefined ? undefined : { amountMinor: Number(minor), currency };
const iso = (value: Date | null | undefined) => (value ? value.toISOString() : undefined);

/** Where the stored ETA must point in each status (contract.json#pickupWaiting.eta: to the pickup until boarding, then to the drop-off). */
const ETA_TARGET_OF: Record<string, "pickup" | "dropoff"> = { accepted: "pickup", driver_to_pickup: "pickup", rider_onboard: "dropoff", in_trip: "dropoff", approaching_dropoff: "dropoff" };

type WaitingRow = { arrivedAt: string; waitFrom?: string; freeWaitMin?: number; freeUntil: string; noShowAt: string; chargedSeconds: number; noShowFee?: Money; noShowDriverShare?: Money; away?: { since: string } };

/**
 * v0.18.7 (Q5, contract.json#pickupWaiting.runningTotal): while the driver waits, the paid seconds and cost so far at
 * read time (no version change): seconds after freeUntil × the trip's per-minute waiting price.
 */
/**
 * v0.18.51 §73 (contract.json#bookedRide0_18_51.waitFrom): when the free waiting starts. Set at arrive from v0.18.51; a
 * trip that arrived before has the clock it is charged by: freeUntil − freeWaitMin (else arrivedAt).
 */
function withWaitFrom(waiting: WaitingRow): WaitingRow {
  if (typeof waiting.waitFrom === "string") return waiting;
  const from = typeof waiting.freeWaitMin === "number" ? new Date(Date.parse(waiting.freeUntil) - waiting.freeWaitMin * 60_000).toISOString() : waiting.arrivedAt;
  return { ...waiting, waitFrom: from };
}

function waitingNow(row: TripRow, stored: WaitingRow, now: Date): WaitingRow & { chargedSecondsNow?: number; chargedSoFar?: Money; paidMinutes?: number } {
  const waiting = withWaitFrom(stored);
  // v0.18.8 (contract.json#arrivedWaiting.projection.waiting): whole paid minutes, rounded up, for the admin waiting box.
  // G6 live fix 7: a trip that ended while the driver was waiting (no-show / cancel from arrived) never boarded, so
  // chargedSeconds stayed 0: count the paid seconds up to the end (freeUntil → ended_at).
  if (row.status !== "arrived") {
    // v0.18.93 (contract.json#autoArrive.money): up to the moment he drove away when it ended while the clock stood still.
    const endedWaiting = waiting.chargedSeconds > 0 || row.boarded_at || !row.ended_at ? 0 : chargedSecondsAt(waiting, new Date(row.ended_at));
    return { ...waiting, paidMinutes: Math.ceil(Math.max(0, waiting.chargedSeconds, endedWaiting) / 60) };
  }
  const terms = tripTerms(row);
  const perMin = (terms?.["waitPerMin"] as Money | undefined)?.amountMinor;
  // v0.18.93 (contract.json#autoArrive.money): frozen at away.since while the driver is away from the pickup.
  const seconds = chargedSecondsAt(waiting, now);
  return { ...waiting, chargedSecondsNow: seconds, paidMinutes: Math.ceil(seconds / 60), ...(perMin !== undefined ? { chargedSoFar: { amountMinor: Math.floor((seconds * perMin) / 60 + 0.5), currency: row.currency } } : {}) };
}

/**
 * Contract §2: the rider never sees the driver's money. v0.18.7 (checker L1): also the driver's part of a fee and the share
 * percentages inside cancellation, waiting and terms. One function for GET answers and for the stream's redaction.
 */
export function hideDriverMoney(projection: Record<string, unknown>): Record<string, unknown> {
  const out = { ...projection };
  const without = (key: string, hidden: string[]) => {
    const value = out[key];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const copy = { ...(value as Record<string, unknown>) };
      for (const h of hidden) delete copy[h];
      out[key] = copy;
    }
  };
  without("cancellation", ["driverShare"]);
  without("waiting", ["noShowDriverShare"]);
  without("terms", ["noShowDriverSharePct", "cancelDriverSharePct"]);
  // v0.18.89 §90 (contract.json#priceDisplay): also the route change's driverTotal and the trip's owedToMovera.
  without("routeChange", ["driverEarnings", "earningsDifference", "driverTotal"]);
  // v0.18.10 (contract.json#finish): the driver's one number, Movera's changes, the old debt and who gets what.
  without("finish", ["driverTotal", "earningsBreakdown", "owedToMovera"]);
  without("tip", ["driverShare"]);
  // v0.18.87: what Movera keeps now (moneyBase.commissionRow) is driver and admin only.
  for (const key of ["driverTotal", "earningsBreakdown", "driverAdjustments", "driverRefundTaken", "debtCollected", "moneySplit", "moveraKeepsNow"]) delete out[key];
  // v0.18.89 §90 (priceDisplay.tripCashToCollect): the rider's view is unchanged — the cash part only once the wallet paid part.
  // v0.18.209 (moveraCredit.weeklyCap.apply): kept with a Movera credit, so the rider sees what he pays in the car.
  if (out["walletApplied"] === undefined && out["moveraCredit"] === undefined && moveraDiscountOf(out["fareLines"]) <= 0) delete out["cashToCollect"];
  // v0.18.92 (moneyBase.lostDriverPaid.tripField): another driver's money, admin only.
  delete out["lostDriverPaid"];
  // v0.18.226 P1c (driverTripDetails.moveraCommission): Movera's commission is driver and admin only.
  delete out["moveraCommission"];
  // Owner bug 2026-11-01 (TripProjection.driverBonusByKind "Admin view only"): the stored event is the admin projection.
  delete out["driverBonusByKind"];
  delete out["adminFlag"];
  delete out["pinAttempts"];
  delete out["pinBlocked"];
  hideReversalDetails(out);
  return out;
}

/** LOC-3 (contract.json#arriveWide.mark): that an arrival was taken on a wide place is the admin's only. */
function hideWideMark(out: Record<string, unknown>): void {
  const unmarked = (value: object): object => Object.fromEntries(Object.entries(value).filter(([key]) => key !== "arrivedOnWide"));
  if (out["waiting"] && typeof out["waiting"] === "object") out["waiting"] = unmarked(out["waiting"]);
  if (Array.isArray(out["stopVisits"])) out["stopVisits"] = (out["stopVisits"] as object[]).map(unmarked);
}

/** v0.18.8: the rider and the driver see that a no-show was reversed, not the admin's reason or name. */
export function hideReversalDetails(out: Record<string, unknown>): void {
  // v0.18.251 (finish.earlyEnd.positionOld): the old position at an early end is the admin's only (the stored event is the admin's).
  const finish = out["finish"] as Record<string, unknown> | null | undefined;
  if (finish && "positionOld" in finish) {
    const { positionOld: _o, ...shown } = finish;
    void _o;
    out["finish"] = shown;
  }
  hideWideMark(out);
  const c = out["cancellation"] as Record<string, unknown> | undefined;
  const r = c?.["reversal"] as Record<string, unknown> | undefined;
  if (c && r) out["cancellation"] = { ...c, reversal: { at: r["at"], driverShareTakenBack: r["driverShareTakenBack"] } };
}

/** v0.18.8 (contract.json#arrivedWaiting.pin): the driver never sees the rider's PIN nor the tries count. */
export function hidePinFromDriver(out: Record<string, unknown>): Record<string, unknown> {
  // v0.18.10: "who gets what" (moneySplit) is the admin's.
  const { pickupPin: _p, pinAttempts: _a, pinBlocked: _b, pinSource: _s, adminFlag: _f, moneySplit: _m, ...rest } = out;
  // v0.18.90 BQ-M21 (moneyBase.lostDriverPaid.driverView): the stored (admin) projection's moveraKeepsNow has the lost
  // driver's payment taken off; the driver's stream gets what Movera keeps from his own trip (the payment added back).
  const lost = (_m as { lostDriverPaid?: { amountMinor?: unknown } } | undefined)?.lostDriverPaid?.amountMinor;
  const keeps = rest["moveraKeepsNow"] as { amountMinor: number; currency: string } | undefined;
  if (keeps && typeof lost === "number" && lost > 0) rest["moveraKeepsNow"] = { ...keeps, amountMinor: keeps.amountMinor + lost };
  void _f;
  void _b;
  void _p;
  void _a;
  hideReversalDetails(rest);
  // v0.18.89 §90 (priceDisplay.cancelPreview): the rider's cancel fee preview is the rider's and the admin's.
  delete rest["cancelPreview"];
  // v0.18.252 (cardPayments.renewalRefused.state): cardRenewal is the rider's and the admin's, never the driver's.
  delete rest["cardRenewal"];
  // What is held on the rider's card is the rider's and the admin's (contract.json#cardPayments.holdShown).
  delete rest["cardHold"];
  // v0.18.92: the lost-driver payment is admin only; the driver's moveraKeepsNow only on a paid end (the stored admin
  // projection of an unpaid end carries the admin's row number).
  delete rest["lostDriverPaid"];
  // Owner bug 2026-11-01 (TripProjection.driverBonusByKind "Admin view only"): never on the driver's stream.
  delete rest["driverBonusByKind"];
  if (rest["moveraKeepsNow"] !== undefined && !isPaidEnd({ status: String(rest["status"]), payment_status: (rest["paymentStatus"] as string | undefined) ?? null })) delete rest["moveraKeepsNow"];
  return rest;
}


/* ---------------------------------------------------------------- v0.18.10 (contract.json#finish) */

const SOS = (contract as unknown as { safety: { sos: { riderStatuses: string[]; driverStatuses: string[] } } }).safety.sos;
const SOS_RIDER = new Set(SOS.riderStatuses);
const SOS_DRIVER = new Set(SOS.driverStatuses);

/**
 * J8 (debtModel.readAtPayment): the paid ends with the rider on board, where the rider's old debt is read and paid:
 * complete, the rider's early end and the driver's cancel on board. A driver cancel before boarding goes back to
 * dispatch (never cancelled_by_driver); the rider's and the admin's cancel have another status and read no debt.
 */
export function debtPaidEnd(trip: Pick<TripRow, "status" | "ended_by_command">): boolean {
  return trip.status === "completed" || trip.ended_by_command === "end_early" || (trip.status === "cancelled_by_driver" && trip.ended_by_command === "cancel");
}

/** positionOld: the driver's last position was too old to say where the car ended (trips.end_info; v0.18.251: in the admin's finish only). */
export type EndInfo = { endedEarly: boolean; endedBy?: "rider" | "driver"; reasonCode?: string; repriced?: boolean; shortKm?: number; shortMin?: number; positionOld?: { ageSeconds: number; distanceMeters: number } };

/** What ended the trip (trips.end_info, set at the end; older trips: from the ending command). */
export function endInfoOf(trip: Pick<TripRow, "end_info" | "ended_by_command" | "cancellation" | "boarded_at">): EndInfo {
  const kept = trip.end_info as EndInfo | null;
  if (kept && typeof kept === "object") return kept;
  const reason = (trip.cancellation as { reasonCode?: string } | null)?.reasonCode;
  if (trip.ended_by_command === "end_early") return { endedEarly: true, endedBy: "rider", ...(reason ? { reasonCode: reason } : {}) };
  if (trip.ended_by_command === "cancel" && trip.boarded_at !== null) return { endedEarly: true, endedBy: "driver", ...(reason ? { reasonCode: reason } : {}) };
  return { endedEarly: false };
}

type MoneyRow = Pick<TripRow, "driver_earnings_minor" | "pickup_pay_minor" | "driver_bonus_minor" | "tip" | "driver_adjustments_minor"> & Partial<Pick<TripRow, "ended_at">>;
const tipMinor = (row: Pick<TripRow, "tip">) => Number((row.tip as { amount?: Money } | null)?.amount?.amountMinor ?? 0);

/**
 * S5 J6 (contract.json#moneyBase.adminFare "the pay never below 0"; supervisor re-check round 2): the one cap of the
 * admin's kept change. Before the end a negative change is shown at most as large as the pay without the tip (earnings +
 * pickup pay + bonus), so a downward re-price (a shorter route, the driven price) never shows a pay below 0, and the paid
 * end writes this same value (keptChange). After the end the row holds what was paid and written (post-end pay changes,
 * refunds taken from the driver, which may reach into the tip), so it is shown as it is.
 */
export function cappedChangeOf(row: MoneyRow): number {
  const change = Number(row.driver_adjustments_minor ?? 0);
  if (change >= 0 || (row.ended_at !== undefined && row.ended_at !== null)) return change;
  const pay = Number(row.driver_earnings_minor ?? 0) + Number(row.pickup_pay_minor ?? 0) + Number(row.driver_bonus_minor ?? 0);
  return Math.max(change, -Math.max(0, pay));
}

/** contract.json#finish.driverMoney (owner G8 Q3): the driver's one number for a trip and its lines (trip line always). */
export function earningsLinesOf(row: MoneyRow): Array<{ code: string; amountMinor: number }> {
  const lines = [
    { code: "trip", amountMinor: Number(row.driver_earnings_minor ?? 0) },
    { code: "pickup_pay", amountMinor: Number(row.pickup_pay_minor ?? 0) },
    { code: "bonus", amountMinor: Number(row.driver_bonus_minor ?? 0) },
    { code: "tip", amountMinor: tipMinor(row) },
    { code: "adjustment", amountMinor: cappedChangeOf(row) },
  ];
  return lines.filter((l) => l.code === "trip" || l.amountMinor !== 0);
}
export const driverTotalOf = (row: MoneyRow): number => earningsLinesOf(row).reduce((sum, l) => sum + l.amountMinor, 0);

/** v0.18.87: a paid trip end (completed, the rider's early end, the driver's end on board, admin complete), as in KPIs. */
const PAID_STATUSES = new Set(["captured", "partially_refunded", "refunded"]);
/** v0.18.90 BQ-M21 (moneyBase.lostDriverPaid): Movera's payments on this trip to the driver(s) who lost it (reassign / cancel). */
export const lostDriverPaidOf = (row: { lost_driver_paid_minor?: string | number | null }): number => Math.max(0, Number(row.lost_driver_paid_minor ?? 0));
export const isPaidEnd = (row: { status: string; payment_status: string | null }): boolean => row.status === "completed" || PAID_STATUSES.has(row.payment_status ?? "");

/** v0.18.92: Movera's share of the fee of an end with no paid ride (feeColumns wrote it as commission), 0 when no fee was charged. */
const unpaidEndShareOf = (row: Pick<TripRow, "cancellation" | "commission_minor">): number =>
  Number((row.cancellation as { fee?: Money | null } | null)?.fee?.amountMinor ?? 0) > 0 ? Number(row.commission_minor ?? 0) : 0;

/**
 * v0.18.209 (contract.json#moveraCredit.cashDue): Movera's credit on a pay-in-car trip (0 otherwise); every cash to
 * collect is fare − wallet − this, never below 0.
 */
// Owner D4 (moveraCredit.order, wallet first): while the trip runs the stored credit is shown as it will be paid, never
// above fare − wallet part, so cashToCollect + moveraCredit + walletApplied = the fare on every view.
const creditOf = (row: Pick<TripRow, "payment_method" | "movera_credit_minor" | "fare_minor" | "wallet_applied_minor" | "fare_lines" | "ended_at">): number =>
  row.payment_method === "cash" ? Math.max(0, Math.min(creditShown(row), Number(row.fare_minor ?? 0) - Number(row.wallet_applied_minor ?? 0))) : 0;

/**
 * Fable 1's rule R16 d (contract 0.18.247): before boarding nothing is fixed yet, so what is to pay in the car is worked
 * out with the discount as booked; from boarding on with the credit fixed there.
 */
const paidByMoveraNow = (row: Pick<TripRow, "payment_method" | "movera_credit_minor" | "fare_minor" | "wallet_applied_minor" | "fare_lines" | "ended_at">): number => {
  if (row.payment_method !== "cash" || row.ended_at !== null || (row.movera_credit_minor !== null && row.movera_credit_minor !== undefined)) return creditOf(row);
  return Math.max(0, Math.min(moveraDiscountOf(row.fare_lines), Number(row.fare_minor ?? 0) - Number(row.wallet_applied_minor ?? 0)));
};

/** An ended trip with a fare the driver collected or the rider paid (complete, the rider's early end, a driver cancel on board). */
const FINISH_COMMANDS = new Set(["complete", "end_early"]);
function finishOf(row: TripRow, viewer: Viewer): Record<string, unknown> | null {
  if (row.ended_at === null) return null;
  const onboardCancel = row.ended_by_command === "cancel" && row.boarded_at !== null && row.payment_status !== null;
  if (!FINISH_COMMANDS.has(row.ended_by_command ?? "") && !onboardCancel) return null;
  const currency = row.currency;
  const fare = Number(row.fare_minor);
  const end = endInfoOf(row);
  const rating = viewer === "driver" ? row.driver_rating_status : row.rating_status;
  // v0.18.99 BQ-M25b (contract.json#priceDisplay.nonCashZero): nothing is collected in the car on a trip not paid there.
  const cashToCollect = row.payment_method === "cash" ? Math.max(0, fare - Number(row.wallet_applied_minor ?? 0) - creditOf(row)) : 0;
  const driverTotal = driverTotalOf(row);
  // v0.18.89 §90 (priceDisplay.owedToMovera, "the cash he collected for the trip"; supervisor must-fix 2026-11-14): the cash
  // he holds = the cash he counted (cash_collected_minor, else fare − walletApplied) on a pay-in-car trip, else 0, plus a
  // cash tip (TripTip method cash, in his hand). The same cash the ledger books (creditTrip cash, the tip's cash entry).
  const tip = row.tip as { amount?: Money; method?: string } | null;
  const cashHeld =
    (row.payment_method === "cash" ? (row.cash_collected_minor === null || row.cash_collected_minor === undefined ? cashToCollect : Number(row.cash_collected_minor)) : 0) +
    (tip?.method === "cash" ? Number(tip.amount?.amountMinor ?? 0) : 0);
  return {
    endedEarly: end.endedEarly,
    ...(end.endedBy ? { endedBy: end.endedBy } : {}),
    ...(end.reasonCode ? { reasonCode: end.reasonCode } : {}),
    ...(end.repriced !== undefined ? { repriced: end.repriced } : {}),
    // v0.18.251 (contract.json#finish.earlyEnd.positionOld): the admin's view only.
    ...(viewer === "admin" && end.positionOld ? { positionOld: { ageSeconds: end.positionOld.ageSeconds, distanceMeters: end.positionOld.distanceMeters } } : {}),
    total: { amountMinor: fare, currency },
    cashToCollect: { amountMinor: cashToCollect, currency },
    ...(viewer !== "rider"
      ? {
          driverTotal: { amountMinor: driverTotal, currency },
          earningsBreakdown: earningsLinesOf(row).map((l) => ({ code: l.code, amount: { amountMinor: l.amountMinor, currency } })),
          // v0.18.89 §90 (contract.json#priceDisplay.owedToMovera): the cash he holds for the trip − finish.driverTotal;
          // above 0 he owes Movera, below 0 Movera owes him.
          owedToMovera: { amountMinor: cashHeld - driverTotal, currency },
        }
      : {}),
    ratingAllowed: rating === "pending",
    // v0.18.209 (contract.json#moveraCredit.receiptNumber): the driver's trip end prints the receipt number (every view).
    ...(row.receipt_number ? { receiptNumber: row.receipt_number } : {}),
  };
}

/**
 * stops[i] with the arrivedAt / leftAt of the matching stop visit (contract.json#stopWaits.projection); v0.18.108 (job C9b)
 * also arrivedBy, away, pausedSeconds and pauseCount (absent when the visit has none).
 */
const VISIT_KEYS = ["arrivedAt", "leftAt", "arrivedBy", "away", "pausedSeconds", "pauseCount"] as const;
export function stopsWithVisits(stops: unknown, visits: unknown): unknown[] {
  const list = Array.isArray(stops) ? stops : [];
  const byIndex = new Map<number, Record<string, unknown>>();
  for (const v of Array.isArray(visits) ? (visits as Array<{ stopIndex?: unknown } & Record<string, unknown>>) : []) {
    if (typeof v?.stopIndex === "number") byIndex.set(v.stopIndex, v);
  }
  return list.map((stop, i) => {
    if (!stop || typeof stop !== "object") return stop;
    // Only the server's visits say arrived / left / away (a client echo of these keys in a stored stop never counts).
    const place = { ...(stop as Record<string, unknown>) };
    for (const k of VISIT_KEYS) delete place[k];
    const v = byIndex.get(i);
    const out: Record<string, unknown> = { ...place };
    for (const k of VISIT_KEYS) if (v?.[k] !== undefined && v[k] !== null) out[k] = v[k];
    return out;
  });
}

/**
 * v0.18.89 §90 (contract.json#priceDisplay.routeChange): the latest route change, with TripRouteChange.driverTotal for the
 * driver and the admin = what he gets for the whole trip with the new route (the change's driverEarnings + the trip's
 * pickupPay + driverBonus). Worked out at read time, so a change stored before v0.18.89 gets it too.
 */
export function routeChangeDriverTotal(row: Pick<TripRow, "pickup_pay_minor" | "driver_bonus_minor">, change: { driverEarnings?: Money } | null): Money | null {
  const earnings = change?.driverEarnings;
  if (!earnings || typeof earnings.amountMinor !== "number") return null;
  return { amountMinor: earnings.amountMinor + Number(row.pickup_pay_minor ?? 0) + Number(row.driver_bonus_minor ?? 0), currency: earnings.currency };
}

function routeChangeView(row: TripRow, viewer: Viewer): unknown {
  const change = row.route_change as { driverEarnings?: Money } | null;
  if (viewer === "rider" || !change || typeof change !== "object") return change;
  const driverTotal = routeChangeDriverTotal(row, change);
  return driverTotal ? { ...change, driverTotal } : change;
}

function headingField(row: TripRow, now: Date): Record<string, unknown> {
  const view = row.heading_check ? headingView(row, now) : null;
  return view ? { headingCheck: view } : {};
}

/** v0.18.170 (contract.json#riderLegRouteLine): trips.eta_route when it is for the trip's current leg; no network call. */
export function riderLegRoute(row: TripRow): { target: "pickup" | "dropoff"; polyline: string } | null {
  // The leg the live ETA follows (contract.json#liveTraffic.calls): to the pickup, or to the drop-off; none while
  // waiting at the pickup or with no driver.
  const target = row.driver_id && !TERMINAL.has(row.status as TripStatus) ? statusTarget(row.status) : null;
  const r = row.eta_route as { target?: unknown; polyline?: unknown } | null;
  if (target === null || !r || r.target !== target || typeof r.polyline !== "string" || r.polyline.length === 0) return null;
  return { target, polyline: r.polyline };
}

/**
 * route-eta-2026-12-01 (Fable single-source design; owner 2026-12-01 "fix it COMPLETELY"): THE leg object every client
 * draws and times from: the stored Google route of the leg under way (trips.eta_route), the same for rider, driver and
 * admin. version = the route's computedAt in whole seconds (a new route = a higher version); every location event carries
 * eta.legVersion, so a client whose leg.version differs re-reads the trip (no "sent once" event). Null with no stored route.
 */
export type TripLeg = { legId: string; target: "pickup" | "dropoff"; polyline: string; meters: number; seconds: number; source: "google"; version: number; computedAt: string };
export function tripLeg(row: TripRow): TripLeg | null {
  const leg = riderLegRoute(row);
  if (leg === null) return null;
  const r = row.eta_route as { meters?: number; seconds?: number; at?: string } | null;
  const at = typeof r?.at === "string" ? r.at : null;
  if (at === null || !Number.isFinite(Date.parse(at))) return null;
  const version = Math.floor(Date.parse(at) / 1000);
  // Review round 2: the stored route's own source (every stored eta_route is a Google answer today; a route that says
  // otherwise is not a leg).
  const source = (row.eta_route as { source?: unknown } | null)?.source ?? "google";
  if (source !== "google") return null;
  return { legId: `${row.trip_id}:${leg.target}:${version}`, target: leg.target, polyline: leg.polyline, meters: Math.round(r?.meters ?? 0), seconds: Math.round(r?.seconds ?? 0), source, version, computedAt: new Date(Date.parse(at)).toISOString() };
}

/** route-eta-2026-12-01: the leg's version (0 = none), carried on every location event as eta.legVersion. */
export const tripLegVersion = (row: Pick<TripRow, "eta_route">): number => {
  const at = (row.eta_route as { at?: unknown } | null)?.at;
  return typeof at === "string" && Number.isFinite(Date.parse(at)) ? Math.floor(Date.parse(at) / 1000) : 0;
};

/**
 * `routeLine` (v0.18.169, contract.json#riderTripRouteLine): set only by the rider's own trip reads (GET /rides/{id},
 * GET /rider/trips/active); the rider view then carries the trip's stored Google route while the trip has not ended.
 */
export function tripProjection(row: TripRow, viewer: Viewer, overrides: { sequence?: number; now?: Date; routeLine?: boolean; leg?: boolean; forEvent?: boolean } = {}): Record<string, unknown> {
  const currency = row.currency;
  const lines = (row.fare_lines as Array<{ code: string; amount: Money }>) ?? [];
  const terms = tripTerms(row);
  // The stored ETA shows while the car is going somewhere (to the pickup, or to the drop-off with the rider on board).
  // Live 5+5 2026-11-08 (problem 5): only an ETA to where the car goes NOW; the pickup ETA kept after boarding is not
  // sent (the trip-start event said "there at the start time" until the next tick).
  const stored = row.driver_id ? (row.eta as { etaSeconds: number; target?: string } | null) : null;
  const eta = stored && ETA_TARGET_OF[row.status] !== undefined && stored.target === ETA_TARGET_OF[row.status] ? stored : null;
  const riderSeesAssignedOnly = viewer === "rider" && row.kind === "scheduled" && row.status === "accepted" && listHeldOf(row);
  const projection: Record<string, unknown> = {
    tripId: row.trip_id,
    rideId: row.trip_id,
    status: row.status,
    version: row.version,
    sequence: overrides.sequence ?? Number(row.sequence),
    kind: row.kind,
    ...(row.scheduled_at ? { scheduledAt: iso(row.scheduled_at) } : {}),
    // v0.18.17 (contract.json#bookLater.rider.projection).
    ...(reservationView(row, viewer === "rider" ? "rider" : viewer === "driver" ? "driver" : "admin") ? { reservation: reservationView(row, viewer === "rider" ? "rider" : viewer === "driver" ? "driver" : "admin") } : {}),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    acceptedAt: iso(row.accepted_at) ?? null,
    riderId: row.rider_id,
    ...(row.driver_id ? { driverId: row.driver_id } : {}),
    ...(row.vehicle_id ? { vehicleId: row.vehicle_id } : {}),
    zoneId: row.zone_id,
    categoryId: row.category_id,
    pickup: row.pickup,
    dropoff: row.dropoff,
    // contract.json#stopWaits.projection: TripProjection.stops[i] gains arrivedAt? / leftAt? from the driver's taps.
    stops: stopsWithVisits(row.stops, row.stop_visits),
    // v0.7.1 (§3.8): the same taps, also as stopVisits (kept for older readers).
    ...(((row.stop_visits as unknown[] | null) ?? []).length ? { stopVisits: row.stop_visits } : {}),
    fare: money(row.fare_minor, currency),
    fareLines: viewer === "rider" ? lines.filter((l) => !DRIVER_ONLY_LINES.has(l.code)) : lines,
    // v0.18.229 (contract.json#appPaymentMethods.viewers): "card" + appPaymentMethod for the driver / rider; admin: the real id.
    paymentMethod: viewerPaymentMethod(row.payment_method, viewer),
    ...appPaymentMethodField(row.payment_method, viewer),
    ...(row.payment_method_id ? { paymentMethodId: row.payment_method_id } : {}),
    // Fable research M1 (contract.json#cardPayments.holdShown): what is held on the rider's card now (rider / admin).
    ...(viewer !== "driver" && row.card_state === "held" && row.hold_amount_minor !== null && row.hold_amount_minor !== undefined ? { cardHold: { amount: money(Number(row.hold_amount_minor), currency) } } : {}),
    ...(row.payment_status ? { paymentStatus: row.payment_status } : {}),
    ratingStatus: viewer === "driver" ? row.driver_rating_status : row.rating_status,
    // The driver's own rating status, for admins and for the driver's realtime stream (redactProjection).
    ...(viewer === "admin" ? { driverRatingStatus: row.driver_rating_status } : {}),
    pinRequired: row.pin_required,
    // v0.18.8: the PIN (rider and admin views; taken out for the driver below and on his stream) and whether it was given.
    ...(row.pin_required && row.pickup_pin ? { pickupPin: row.pickup_pin, pinVerified: row.pin_verified_at !== null, pinAttempts: Number(row.pin_attempts ?? 0), pinBlocked: row.pin_blocked === true } : {}),
    // v0.18.175 (contract.json#pinPerZone.pinSource): why the trip needs a PIN (rider and admin; taken out for the driver).
    ...(row.pin_required ? { pinSource: pinSourceOf(row.booking_rules) } : {}),
    // Owner D (v0.18.19): a held booked ride shows the rider "Driver assigned" only; the driver from driver_to_pickup on.
    // v0.18.152 (bookLater.liveFixes.driverShown, owner 2026-11-21 (A)): only while a list driver holds it or held it
    // before; a booked ride no list driver ever held shows its driver at accept, like a normal ride.
    ...(row.driver_summary && !riderSeesAssignedOnly ? { driver: row.driver_summary } : {}),
    ...(riderSeesAssignedOnly && row.driver_id ? { driverAssigned: true } : {}),
    // v0.18.7 (Q1): the rider as the driver sees him; never in the rider's own view.
    ...(row.rider_summary && viewer !== "rider" ? { rider: row.rider_summary } : {}),
    // v0.18.205 (contract.json#guestBooking): the guest booked for; the driver sees it only where he sees the account
    // holder's first name (from accept, set and cleared with rider_summary). No key on an ordinary trip.
    ...(row.guest_name && (viewer !== "driver" || row.rider_summary) ? { guestName: row.guest_name } : {}),
    // v0.18.7: the rules this trip is charged by, and the server's road-route ETA (TripEta) while it has one.
    ...(terms ? { terms } : {}),
    ...(eta ? { eta, etaSeconds: eta.etaSeconds } : {}),
    // v0.18.13 (G5-8, contract.json#pickupWaiting.headingCheck.projection): the latest heading-to-pickup check.
    ...headingField(row, overrides.now ?? new Date()),
    ...(row.waiting ? { waiting: waitingNow(row, row.waiting as WaitingRow, overrides.now ?? new Date()) } : {}),
    ...(row.cancellation ? { cancellation: row.cancellation } : {}),
    // v0.18.226 P1b 2D (contract.json#finish.receipt.fields226.pickedUp): an ended trip tells the rider whether he was
    // picked up (a ride cancelled before pickup: false; it has no receipt). Live trips have no key.
    ...(viewer === "rider" && TERMINAL.has(row.status as TripStatus) ? { pickedUp: (row.boarded_at ?? row.started_at) != null } : {}),
    // v0.18.186 (contract.json#upgradeWhileSearching.projection): the rider switched category while searching.
    ...(row.upgraded_from_category_id && row.upgraded_at ? { upgrade: { fromCategoryId: row.upgraded_from_category_id, toCategoryId: row.category_id, at: new Date(row.upgraded_at).toISOString() } } : {}),
    // v0.18.9 (contract.json#onTrip): the server's ride check (every viewer) and the latest route change.
    ...(row.ride_check ? { rideCheck: row.ride_check } : {}),
    ...(row.route_change ? { routeChange: routeChangeView(row, viewer) } : {}),
    ...(viewer === "admin" && row.admin_flag ? { adminFlag: row.admin_flag } : {}),
  };
  if (row.quote_id) {
    projection["quote"] = { quoteId: row.quote_id, total: money(row.booked_fare_minor, currency), expiresAt: iso(row.quote_expires_at ?? row.created_at) };
  }
  if (viewer !== "rider") {
    const earnings = money(row.driver_earnings_minor, currency);
    if (earnings) projection["driverEarnings"] = earnings;
    const commission = money(row.commission_minor, currency);
    if (commission) projection["commission"] = commission;
  }
  if (viewer !== "rider") {
    const pickupPay = money(row.pickup_pay_minor, currency);
    if (pickupPay && pickupPay.amountMinor > 0) projection["pickupPay"] = pickupPay;
    const bonus = money(row.driver_bonus_minor, currency);
    if (bonus && bonus.amountMinor > 0) projection["driverBonus"] = bonus;
  }
  // v0.18.10 (contract.json#finish): the tip, the finish block, the driver's one number, the old debt and "who gets what".
  if (row.tip) {
    const { driverShare, ...forRider } = row.tip as Record<string, unknown>;
    projection["tip"] = viewer === "rider" ? forRider : { ...forRider, driverShare };
  }
  const finish = finishOf(row, viewer);
  if (finish) projection["finish"] = finish;
  if (viewer !== "rider" && row.driver_id) {
    projection["driverTotal"] = { amountMinor: driverTotalOf(row), currency };
    projection["earningsBreakdown"] = earningsLinesOf(row).map((l) => ({ code: l.code, amount: { amountMinor: l.amountMinor, currency } }));
    const adjustments = cappedChangeOf(row);
    if (adjustments !== 0) projection["driverAdjustments"] = { amountMinor: adjustments, currency };
    if (Number(row.driver_refund_taken_minor ?? 0) > 0) projection["driverRefundTaken"] = { amountMinor: Number(row.driver_refund_taken_minor), currency }; // v0.18.226 P1 step 5 R3: part of driverAdjustments
  }
  const debt = debtOf(lines);
  if (viewer !== "rider" && debt > 0) projection["debtCollected"] = { amountMinor: debt, currency };
  // v0.18.209 (contract.json#moveraCredit.views): the credit fixed for this pay-in-car trip, the same number on the
  // rider, driver and admin views as the movera_credit entry and the receipt's discount line; absent = none.
  const moveraCredit = creditOf(row);
  if (moveraCredit > 0) projection["moveraCredit"] = { amountMinor: moveraCredit, currency };
  if (moveraCredit > 0 && row.movera_credit_reversed_at) projection["moveraCreditReversed"] = true;
  // v0.18.209 (contract.json#moveraCredit.taximeter): the full fare as the taximeter's fixed price and the split rider +
  // "faktura/kredit Movera", driver view only; absent unless the taximeter line was ON at accept (byte-identical off).
  // The stored trip event (built with forEvent: true) carries it too, so the driver's stream has it;
  // realtime/events.ts redactProjection takes it out for the admin and the rider streams (and their replays).
  if (viewer === "driver" || (viewer === "admin" && overrides.forEvent === true)) {
    const taximeter = taximeterOf(row, isPaidEnd(row));
    if (taximeter) projection["taximeter"] = taximeter;
  }
  if (viewer !== "rider") {
    const refunded = Number(row.refunded_minor ?? 0);
    const tip = tipMinor(row);
    // Checker (1): the parts always add up to what the rider paid. Movera is the rest after the driver's one number (which
    // holds the tip, pay changes and refunds taken from him) and the old fee; a refund Movera pays lowers Movera's part.
    // v0.18.209 (contract.json#moveraCredit.rule): on a paid end Movera paid its credit, not the rider (until reversed).
    const creditPaid = row.ended_at !== null && !row.movera_credit_reversed_at ? moveraCredit : 0;
    // A ride moved to card with a discount: the card did not pay that part (payments/cardPays.ts).
    const riderPaid = Number(row.fare_minor) - creditPaid - cardDiscountPaid(row) + tip - refunded;
    const driverPart = row.driver_id ? driverTotalOf(row) : 0;
    // v0.18.90 BQ-M21 (contract.json#moneyBase.lostDriverPaid, owner 2026-11-13 "Movera commission is how much movera
    // keep"): what Movera paid on this trip to the driver(s) who lost it is taken off what Movera keeps — on the admin
    // view only: the driver's view stays what Movera keeps from HIS trip (another driver's money is never sent to him).
    const lost = viewer === "admin" ? lostDriverPaidOf(row) : 0;
    const movera = { amountMinor: riderPaid - driverPart - debt - lost, currency };
    // BQ-M24 (contract.json#moneyBase.commissionRow.admin "while the trip is not paid yet (no moneySplit)"): only on a paid end.
    if (viewer === "admin" && isPaidEnd(row)) {
      projection["moneySplit"] = {
        riderPaid: { amountMinor: riderPaid, currency },
        driverTotal: { amountMinor: driverPart, currency },
        movera,
        debtCollected: { amountMinor: debt, currency },
        ...(tip > 0 ? { tip: { amountMinor: tip, currency } } : {}),
        refunded: { amountMinor: refunded, currency },
        ...(lost > 0 ? { lostDriverPaid: { amountMinor: lost, currency } } : {}),
      };
    }
    // v0.18.87 BQ-M19 (contract.json#moneyBase.commissionRow, owner 2026-11-13 "Movera commission is how much movera
    // keep"): what Movera keeps NOW on a paid trip (= moneySplit.movera, later pay changes and bonuses included), on the
    // driver and admin views, for the "Movera commission" rows. Absent before a paid end (the apps hide the row).
    if (isPaidEnd(row)) projection["moveraKeepsNow"] = { ...movera };
    // v0.18.226 P1c (contract.json#driverTripDetails.moveraCommission, owner 2026-12-16 "one Movera fee everywhere"):
    // Movera's real commission on a paid ride, never net, never negative (driver and admin views, as moveraKeepsNow).
    if (isPaidEnd(row)) projection["moveraCommission"] = { amountMinor: moveraCommissionOf(row), currency };
    if (viewer === "admin") {
      // v0.18.92 (contract.json#moneyBase.lostDriverPaid.tripField): the lost-driver payment on every trip, paid or not.
      if (lost > 0) projection["lostDriverPaid"] = { amountMinor: lost, currency };
      // v0.18.92 (moneyBase.commissionRow.admin, supervisor G1): an end with no paid ride keeps the quote's commission on the
      // row; what Movera keeps there is its share of the cancel / no-show fee (feeColumns; 0 on a free end) − lostDriverPaid.
      if (row.ended_at !== null && !isPaidEnd(row)) projection["moveraKeepsNow"] = { amountMinor: unpaidEndShareOf(row) - lost, currency };
      // v0.18.92 (owner rule: the apps never work money out): under way, what Movera keeps if it ends as booked = the trip's
      // commission − lostDriverPaid, so the admin row is always this one server number.
      else if (row.ended_at === null && row.commission_minor !== null && row.commission_minor !== undefined) projection["moveraKeepsNow"] = { amountMinor: Number(row.commission_minor) - lost, currency };
    }
  }
  // v0.18.10 (owner G8 Q4): SOS only once a driver is assigned (safety.sos.*Statuses); "Call 112" is always there.
  if (viewer === "rider") projection["sosAvailable"] = SOS_RIDER.has(row.status);
  if (viewer === "driver") projection["sosAvailable"] = SOS_DRIVER.has(row.status);
  // Owner bug 2026-11-01: the admin sees the money (and badge) per kind of offer while the trip waits for a driver.
  if (viewer === "admin" && (row.bonus_exclusive_minor !== null && row.bonus_exclusive_minor !== undefined || row.bonus_radar_minor !== null && row.bonus_radar_minor !== undefined || Number(row.driver_bonus_minor ?? 0) > 0 || row.priority)) {
    projection["driverBonusByKind"] = {
      exclusive: { amountMinor: bonusFor(row, "exclusive"), currency, priority: priorityFor(row, "exclusive") },
      radar: { amountMinor: bonusFor(row, "radar"), currency, priority: priorityFor(row, "radar") },
    };
  }
  // v0.18.33 (owner answer 2026-11-05): a live trip queued behind its driver's current trip (driver and admin views).
  if (viewer !== "rider" && row.next_after_trip_id) projection["nextAfterTripId"] = row.next_after_trip_id;
  // Owner Q3 + Q5: the rider's app shows a free cancel for a queued trip, and for a chained one from freeCancelAt.
  if (row.chained) projection["chain"] = { queued: Boolean(row.next_after_trip_id), ...(row.chain_free_cancel_at ? { freeCancelAt: new Date(row.chain_free_cancel_at).toISOString() } : {}) };
  // v0.18.33 (owner Q6, contract.json#afterTestRules.walletFirst): the rider's per-ride wallet switch (rider and admin views).
  if (viewer !== "driver") projection["walletFirst"] = (row.booking_rules as { walletFirst?: boolean } | null)?.walletFirst !== false;
  // v0.18.89 §90 BQ-M22 (contract.json#priceDisplay.cancelPreview): what a rider cancel costs now / after the free minutes
  // (rider and admin views; never the driver's, nor his stream: hidePinFromDriver).
  const cancelPreview = viewer !== "driver" ? cancelPreviewOf(row, overrides.now ?? new Date()) : null;
  if (cancelPreview) projection["cancelPreview"] = cancelPreview;
  // The wallet pays first; the driver collects the rest in cash (shown once the wallet covers part of it).
  const wallet = Number(row.wallet_applied_minor ?? 0);
  if (wallet > 0) {
    projection["walletApplied"] = money(wallet, currency);
    // v0.18.99 BQ-M25b (contract.json#priceDisplay.nonCashZero): 0 on a trip not paid in the car.
    projection["cashToCollect"] = money(row.payment_method === "cash" ? Math.max(0, Number(row.fare_minor) - wallet - paidByMoveraNow(row)) : 0, currency);
  }
  // v0.18.209 (contract.json#moveraCredit.weeklyCap.apply, "the rider's trip view shows the price before the trip is
  // completed"): with a Movera credit every viewer gets the cash to collect, so no app subtracts it itself.
  if (wallet <= 0 && paidByMoveraNow(row) > 0) projection["cashToCollect"] = money(Math.max(0, Number(row.fare_minor) - paidByMoveraNow(row)), currency);
  // v0.18.89 §90 (contract.json#priceDisplay.tripCashToCollect): the driver and the admin get it on every pay-in-car trip
  // from accept, also when the wallet paid nothing (fare − walletApplied); the rider's view is unchanged.
  if (viewer !== "rider" && row.payment_method === "cash" && row.driver_id && row.accepted_at) {
    projection["cashToCollect"] = money(Math.max(0, Number(row.fare_minor) - wallet - paidByMoveraNow(row)), currency);
  }
  // The rider's latest waiting step, while searching or offered, and the busy message on an expired trip (§3.6).
  if (viewer !== "driver" && row.search_step && ["searching", "offered", "expired"].includes(row.status)) projection["searchStep"] = row.search_step;
  // Admins only: the driver sent no position for 30 minutes with the rider on board (owner decision 2026-10-26).
  if (viewer === "admin" && row.driver_silent_alert) projection["driverSilentAlert"] = row.driver_silent_alert;
  // v0.18.169 (contract.json#riderTripRouteLine, owner 2026-11-27 "App rider blocked here", "Oui, corriger"): the
  // trip's stored Google route (from its quote, no new call), so the rider's Finding map keeps the road after a
  // reopen. Rider reads only and only until the trip ended; never driver/admin, never realtime (events store the
  // admin projection).
  if (viewer === "rider" && overrides.routeLine && row.route_polyline && !TERMINAL.has(row.status as TripStatus)) projection["routePolyline"] = row.route_polyline;
  // v0.18.170 (contract.json#riderLegRouteLine; owner approved "rider Waiting/on-trip road line from the stored Google
  // route, 0 extra Google calls"): the stored Google route of the current leg (trips.eta_route, the one the live ETA
  // follows), so Waiting for driver and the on-trip map draw the road. Same gate as routePolyline, and only when its
  // target is the trip's current leg.
  if (viewer === "rider" && overrides.routeLine) {
    const leg = riderLegRoute(row);
    if (leg) projection["legRoute"] = leg;
  }
  // route-eta-2026-12-01: the one leg object on the trip reads of every viewer (never events or lists).
  if (overrides.leg && !TERMINAL.has(row.status as TripStatus)) {
    const leg = tripLeg(row);
    if (leg) projection["leg"] = leg;
    // The booked trip time (pickup to drop-off, the quote's route): Waiting for driver's arrive-by = the pickup ETA +
    // this, never a local estimate.
    if (typeof row.duration_seconds === "number" && row.duration_seconds > 0) projection["tripSeconds"] = row.duration_seconds;
  }
  if (viewer === "driver") return hidePinFromDriver(projection);
  return viewer === "rider" ? hideDriverMoney(projection) : projection;
}

/**
 * The cash the driver collects in the car on a pay-in-car trip: the fare less her wallet part less what Movera pays
 * (discount, credit), the same number as TripProjection.cashToCollect; 0 on a trip not paid in the car.
 */
export function cashToCollectOf(row: TripRow): { amountMinor: number; currency: string } {
  const minor = row.payment_method === "cash" ? Math.max(0, Number(row.fare_minor) - Number(row.wallet_applied_minor ?? 0) - paidByMoveraNow(row)) : 0;
  return { amountMinor: minor, currency: row.currency };
}
