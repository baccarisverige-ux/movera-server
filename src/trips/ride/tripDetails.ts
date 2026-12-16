import { sql } from "kysely";
import type { Executor } from "../../db/db.js";
import type { TripRow } from "../../db/tripLog.js";
import { isCardMethod } from "../../payments/cardZone.js";
import { readOwnTrip } from "../commands.js";
import { isPaidEnd, tripProjection } from "../projection.js";
import { NET_KINDS } from "./history.js";

/**
 * v0.18.226 P1c (contract.json#driverTripDetails; owner 2026-12-16, Rules mockups/receipts-2026-12-16/driver-trip-details-sv-v5-*):
 * GET /driver/trips/{tripId}/details, the driver app's Trip details page (Trip history → one trip) and the waybill of that
 * one past trip. The trip's own driver only (readOwnTrip: any other caller, a fleet owner or another member included, gets
 * 404 trip_not_found). One read of the trip row, its earnings entries, its refunds taken from the driver, its claimed offer
 * and its car; nothing stored, nothing worked out that the server does not already work out (the money is the driver view
 * of tripProjection: fare, fareLines, moveraKeepsNow, tip, driverTotal, finish.owedToMovera).
 */

type Money = { amountMinor: number; currency: string };
type Place = { address?: string; lat?: number; lng?: number; [k: string]: unknown };

/**
 * driverTripDetails.lineGroups: how the page groups the fare lines. base = "Grundpris", extras = "Tillägg", discount = the
 * rider's promotion (negative), earlierFee = the rider's old unpaid fee collected on this trip (to Movera, never the
 * driver's), driverOnly = paid by Movera to the driver, never in the rider's price.
 */
export const LINE_GROUPS: Readonly<Record<string, "base" | "extras" | "discount" | "earlierFee" | "driverOnly">> = {
  base: "base",
  distance: "base",
  time: "base",
  surge: "base",
  minimum_adjust: "base",
  maximum_adjust: "base",
  fixed_route: "base",
  rounding: "base",
  rider_raise: "base",
  stops: "extras",
  waiting: "extras",
  stop_waiting: "extras",
  pickup_fee: "extras",
  extras: "extras",
  airport: "extras",
  reservation_fee: "extras",
  app_fee: "extras",
  cancel_fee: "extras",
  discount: "discount",
  outstanding_fee: "earlierFee",
  pickup_pay: "driverOnly",
  driver_bonus: "driverOnly",
};
/** A code a newer contract adds is shown as an extra (never dropped, never in the base). */
export const lineGroupOf = (code: string) => LINE_GROUPS[code] ?? "extras";
const WAITING_CODES = new Set(["waiting", "stop_waiting"]);

/**
 * driverTripDetails.places: THE one place where a past trip's pickup, stops and drop-off are shaped for the driver. Today
 * they go out exactly as stored (no privacy rule is decided yet); a later rule (shortened street, rounded point after N
 * hours) is added here and nowhere else.
 */
export function driverPlace(place: unknown, _endedAt: Date | null): Place | null {
  return place && typeof place === "object" ? (place as Place) : null;
}

const m = (amountMinor: number, currency: string): Money => ({ amountMinor, currency });
const asMoney = (v: unknown): Money | undefined => (v && typeof v === "object" && typeof (v as Money).amountMinor === "number" ? (v as Money) : undefined);

export async function driverTripDetails(ex: Executor, driverId: string, tripId: string): Promise<Record<string, unknown>> {
  const row: TripRow = await readOwnTrip(ex, tripId, { actor: "driver", subjectId: driverId });
  const view = tripProjection(row, "driver");
  const currency = row.currency;
  const ended = row.ended_at ? new Date(row.ended_at) : null;

  // The same sums as GET /driver/trips (history.ts): earned = his net entries of this trip, cash = trip + tip cash.
  const sums = await ex
    .selectFrom("earnings_entries")
    .select(sql<string>`coalesce(sum(amount_minor) FILTER (WHERE kind IN (${sql.join(NET_KINDS.map((k) => sql.lit(k)))})), 0)`.as("earned"))
    .select(sql<string>`coalesce(sum(cash_minor) FILTER (WHERE kind IN ('trip', 'tip')), 0)`.as("cash"))
    .where("driver_id", "=", driverId)
    .where("trip_id", "=", tripId)
    .where("currency", "=", currency)
    .executeTakeFirst();
  const earned = Number(sums?.earned ?? 0);
  const cash = Number(sums?.cash ?? 0);

  // A refund taken from him: the admin's reason as written (he was already told it: finish.refund.driverNotice).
  const refundReasons = (
    await ex.selectFrom("refunds").select(["reason", "created_at"]).where("trip_id", "=", tripId).where("from_driver", "=", true).where("status", "=", "done").orderBy("created_at").execute()
  ).map((r) => r.reason);

  // Waybill: how the trip reached him (the offer he claimed) and the car's seats.
  const offer = await ex.selectFrom("offers").select("kind").where("trip_id", "=", tripId).where("driver_id", "=", driverId).where("status", "=", "claimed").orderBy("sent_at", "desc").executeTakeFirst();
  const car = row.vehicle_id ? await ex.selectFrom("vehicles").select(["seats"]).where("vehicle_id", "=", row.vehicle_id).executeTakeFirst() : undefined;

  // ---- money (all from the driver view of tripProjection, or the row the projection reads)
  const lines = ((view["fareLines"] as Array<{ code: string; amount: Money }> | undefined) ?? []).map((l) => ({ code: l.code, group: lineGroupOf(l.code), amount: l.amount }));
  const sumOf = (group: string) => lines.filter((l) => l.group === group).reduce((s, l) => s + l.amount.amountMinor, 0);
  const fare = asMoney(view["fare"]);
  const tip = view["tip"] as { amount?: Money; method?: string; driverShare?: Money } | undefined;
  const tipMinor = tip?.amount?.amountMinor ?? 0;
  const debt = asMoney(view["debtCollected"])?.amountMinor ?? 0;
  const keeps = asMoney(view["moveraKeepsNow"]);
  const driverTotal = asMoney(view["driverTotal"]);
  const finish = view["finish"] as { endedEarly?: boolean; endedBy?: string; reasonCode?: string; owedToMovera?: Money; receiptNumber?: string } | undefined;
  const credit = asMoney(view["moveraCredit"])?.amountMinor ?? 0;
  const creditPaid = ended !== null && !row.movera_credit_reversed_at ? credit : 0;
  const refunded = Number(row.refunded_minor ?? 0);
  const paid = isPaidEnd(row) && fare !== undefined;
  // passengerPaid: what the passenger paid for THIS ride = the server's riderPaid (projection moneySplit rule) less the tip
  // and the old fee: fare − Movera credit paid − refunded − debtCollected. So, on every paid end:
  // passengerPaid − moveraKeepsNow + tip = driverTotal (the rows add up; proven in the tests).
  const passengerPaid = paid ? fare.amountMinor - creditPaid - refunded - debt : null;
  const waiting = lines.filter((l) => WAITING_CODES.has(l.code)).reduce((s, l) => s + l.amount.amountMinor, 0);
  const adjustments = asMoney(view["driverAdjustments"]);
  const cancellation = view["cancellation"] as Record<string, unknown> | undefined;

  const summary: Record<string, unknown> = {
    currency,
    earned: m(earned, currency),
    ...(driverTotal ? { driverTotal } : {}),
    lines,
    ...(fare ? { fare, base: m(sumOf("base"), currency), extras: m(sumOf("extras"), currency) } : {}),
    ...(sumOf("discount") !== 0 ? { discount: m(sumOf("discount"), currency) } : {}),
    ...(passengerPaid !== null ? { passengerPaid: m(passengerPaid, currency) } : {}),
    ...(keeps && paid ? { moveraKeepsNow: keeps } : {}),
    ...(creditPaid > 0 ? { moveraCredit: m(creditPaid, currency) } : {}),
    ...(refunded > 0 ? { refunded: m(refunded, currency) } : {}),
    ...(tipMinor > 0 && tip?.amount ? { tip: tip.amount } : {}),
    ...(asMoney(view["pickupPay"]) ? { pickupPay: view["pickupPay"] } : {}),
    ...(asMoney(view["driverBonus"]) ? { driverBonus: view["driverBonus"] } : {}),
    ...(waiting > 0 ? { waiting: m(waiting, currency) } : {}),
    ...(debt > 0 ? { debtCollected: m(debt, currency) } : {}),
    ...(adjustments ? { driverAdjustments: { amount: adjustments, reasons: refundReasons } } : {}),
    ...(cash > 0 ? { cashCollected: m(cash, currency) } : {}),
    ...(finish?.owedToMovera ? { owedToMovera: finish.owedToMovera } : {}),
  };

  const pickedUp = row.boarded_at ?? row.started_at;
  const pickedUpAt = pickedUp ? new Date(pickedUp) : null;
  const rider = view["rider"] as { firstName?: string } | undefined;
  const driver = view["driver"] as { firstName?: string; vehicle?: { make?: string; model?: string; color?: string; plate?: string } } | undefined;
  const method = row.payment_method ?? "";

  return {
    tripId: row.trip_id,
    status: row.status,
    kind: row.kind,
    booked: row.kind === "scheduled",
    categoryId: row.category_id,
    createdAt: new Date(row.created_at).toISOString(),
    ...(row.accepted_at ? { acceptedAt: new Date(row.accepted_at).toISOString() } : {}),
    ...(pickedUpAt ? { pickedUpAt: pickedUpAt.toISOString() } : {}),
    ...(ended ? { endedAt: ended.toISOString() } : {}),
    ...(pickedUpAt && ended && ended.getTime() >= pickedUpAt.getTime() ? { durationSeconds: Math.round((ended.getTime() - pickedUpAt.getTime()) / 1000) } : {}),
    ...(row.distance_meters !== null && row.distance_meters !== undefined ? { distanceMeters: Number(row.distance_meters) } : {}),
    ...(finish ? { end: { endedEarly: finish.endedEarly === true, ...(finish.endedBy ? { endedBy: finish.endedBy } : {}), ...(finish.reasonCode ? { reasonCode: finish.reasonCode } : {}) } } : {}),
    ...(cancellation ? { cancellation } : {}),
    pickup: driverPlace(row.pickup, ended),
    dropoff: driverPlace(row.dropoff, ended),
    stops: (((row.stops as unknown[] | null) ?? []).map((s) => driverPlace(s, ended)).filter((s): s is Place => s !== null)),
    ...(rider?.firstName ? { riderFirstName: rider.firstName } : {}),
    ...(typeof view["guestName"] === "string" ? { guestName: view["guestName"] } : {}),
    paymentMethod: method,
    cardNoCollect: isCardMethod(method),
    summary,
    waybill: {
      ...(row.accepted_at ? { issuedAt: new Date(row.accepted_at).toISOString() } : {}),
      ...(driver?.firstName ? { driverFirstName: driver.firstName } : {}),
      ...(driver?.vehicle && Object.keys(driver.vehicle).length ? { vehicle: driver.vehicle } : {}),
      ...(car?.seats ? { seats: Number(car.seats) } : {}),
      ...(offer ? { matchedVia: offer.kind } : {}),
      ...(finish?.receiptNumber ? { receiptNumber: finish.receiptNumber } : {}),
    },
  };
}
