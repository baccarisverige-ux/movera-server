import { sql } from "kysely";
import type { Executor } from "../../db/db.js";
import type { TripRow } from "../../db/tripLog.js";
import { isCardMethod } from "../../payments/cardZone.js";
import { cardDiscountPaid } from "../../payments/cardPays.js";
import { readOwnTrip } from "../commands.js";
import { isPaidEnd, tripProjection } from "../projection.js";
import { NET_KINDS } from "./history.js";
import { moveraCommissionOf } from "./moveraCommission.js";
import { ApiError } from "../../http/errors.js";
import { TERMINAL, type TripStatus } from "../../rules/transitions.js";
import { withCallOpenUntil } from "../../calls/openUntil.js";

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
  delay: "base",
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

const COUNTRIES = new Set(["sverige", "sweden", "norge", "norway", "danmark", "denmark", "suomi", "finland", "france", "frankrike", "tunisie", "tunisia", "tunisien", "deutschland", "germany", "tyskland"]);
const REGION_SUFFIXES = [" kommun", " län", " municipality", " county", " region", " governorate", " gouvernorat", " département"];
const REGION_PREFIXES = ["gouvernorat ", "département ", "région ", "délégation "];
const POSTAL = /^[A-Z]{0,2}[-\s]?\d{3,5}(\s?\d{2,3})?$/;
const POSTAL_FIRST = /^(?:[A-Z]{1,2}[-\s]?)?\d{3}\s?\d{2}\s+|^\d{4,5}\s+/;
const BIS_TER = /^(?:bis|ter|quater)$/i;
/** A flat / door word and the token after it ("lgh 1101", "appt 3"): dropped with it. */
const FLAT_WORDS = new Set(["lgh", "lgh.", "lägenhet", "apt", "apt.", "appt", "appt.", "apartment", "porte", "bâtiment", "bat", "bât."]);
/** Month names: a day before a month or a year after one is part of a street NAME ("Avenue du 8 Mai 1945"). */
const MONTHS = new Set(["januari", "februari", "mars", "april", "maj", "juni", "juli", "augusti", "september", "oktober", "november", "december", "janvier", "février", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre", "january", "february", "march", "may", "june", "july", "august"]);

/** A road code (letters then digits): E4, A6, N7, D906, RN7. Upper-case only, so "nr12" never passes as one. */
const ROAD_CODE = /^[A-Z]{1,3}\d{1,4}$/;
/** A number label ("N° 12", "nr 5", "no. 3"): dropped with the number after it. */
const NUMBER_LABELS = new Set(["n°", "nº", "no", "no.", "nr", "nr.", "num", "num."]);
const hasDigit = (w: string) => /\d/.test(w);

/**
 * The words of one address part without any house / flat number (supervisor 1b: a token that CONTAINS a digit never
 * passes: "12", "12B", "12bis", "12:a", "12A-C", "N°12", "nr12", "3tr", "4:e"), except a road code (E4, D906) and a date
 * in a street name (a 1-2 digit day before a month, a 4-digit year after one: "Avenue du 8 Mai 1945").
 */
function withoutNumbers(part: string): string {
  const words = part.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const lower = w.toLowerCase();
    if (FLAT_WORDS.has(lower) || (NUMBER_LABELS.has(lower) && words[i + 1] !== undefined && hasDigit(words[i + 1]!))) {
      i++; // the flat / door / labelled number after it
      continue;
    }
    if (BIS_TER.test(w) && i > 0 && hasDigit(words[i - 1]!)) continue;
    if (hasDigit(w)) {
      const next = words[i + 1]?.toLowerCase();
      const prev = words[i - 1]?.toLowerCase();
      const day = /^\d{1,2}$/.test(w) && next !== undefined && MONTHS.has(next);
      const year = /^\d{4}$/.test(w) && prev !== undefined && MONTHS.has(prev);
      if (!day && !year && !ROAD_CODE.test(w)) continue;
    }
    out.push(w);
  }
  return out.join(" ");
}

/**
 * driverTripDetails.places.mask (owner 2026-12-16 Q1 "the driver's trip history hides exact addresses"): an ended trip's
 * place for the driver's history: the street WITHOUT its house number, and the town (country, region and postal code
 * dropped), e.g. "Storgatan 12, 151 72 Södertälje, Sverige" -> "Storgatan, Södertälje"; the app writes "Nära" before it.
 */
export function maskedAddress(address: string): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const raw of address.split(",")) {
    let part = raw.trim();
    if (!part) continue;
    const lower = part.toLowerCase();
    if (COUNTRIES.has(lower) || REGION_SUFFIXES.some((x) => lower.endsWith(x)) || REGION_PREFIXES.some((x) => lower.startsWith(x)) || POSTAL.test(part)) continue;
    part = part.replace(POSTAL_FIRST, "").trim();
    part = withoutNumbers(part).trim();
    if (!part || seen.has(part.toLowerCase())) continue;
    seen.add(part.toLowerCase());
    parts.push(part);
  }
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts[0]}, ${parts[parts.length - 1]}`;
}
/** About 100 m: 3 decimals. */
const round3 = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1000) / 1000 : undefined);

/**
 * driverTripDetails.places: THE one place where a past trip's pickup, stops and drop-off are shaped for the driver's
 * history (owner Q1; the route answers ended trips only): maskedAddress + the point rounded to 3 decimals. Only address,
 * lat and lng go out. The waybill part keeps the full address text.
 */
export function driverPlace(place: unknown): Place | null {
  if (!place || typeof place !== "object") return null;
  const p = place as Place;
  const out: Place = {};
  if (typeof p.address === "string") out.address = maskedAddress(p.address);
  const lat = round3(p.lat);
  const lng = round3(p.lng);
  if (lat !== undefined) out.lat = lat;
  if (lng !== undefined) out.lng = lng;
  return out;
}
/** The waybill's place: the full address text only (owner Q1); the sheet draws no map, so no point goes with it. */
const fullPlace = (place: unknown): Place | null => {
  if (!place || typeof place !== "object") return null;
  const p = place as Place;
  return typeof p.address === "string" ? { address: p.address } : {};
};

/** The page's cancellation: who, why, when and the fee with his share; never the free-text note or the reversal details. */
const CANCELLATION_KEYS = ["actor", "reasonCode", "at", "fee", "feeStatus", "feeKind", "driverShare"] as const;
function cancellationShown(c: unknown): Record<string, unknown> | null {
  if (!c || typeof c !== "object") return null;
  const src = c as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of CANCELLATION_KEYS) if (src[k] !== undefined) out[k] = src[k];
  return out;
}

const m = (amountMinor: number, currency: string): Money => ({ amountMinor, currency });
const asMoney = (v: unknown): Money | undefined => (v && typeof v === "object" && typeof (v as Money).amountMinor === "number" ? (v as Money) : undefined);

export async function driverTripDetails(ex: Executor, driverId: string, tripId: string): Promise<Record<string, unknown>> {
  const row: TripRow = await readOwnTrip(ex, tripId, { actor: "driver", subjectId: driverId });
  // A past-trip page: a trip that has not ended yet is refused like GET /trips/{tripId}/path (the live screens read it).
  if (!TERMINAL.has(row.status as TripStatus)) throw new ApiError("invalid_transition", "The trip has not ended yet.", { reason: "trip_not_ended" });
  const view = tripProjection(row, "driver");
  const currency = row.currency;
  const ended = row.ended_at ? new Date(row.ended_at) : null;
  const pickedUpRaw = row.boarded_at ?? row.started_at;
  const pickedUpAt = pickedUpRaw ? new Date(pickedUpRaw) : null;
  // Owner ruling 2026-12-16 (Fable P1): pickup happened = a ride (waybill, ride check, normal layout); else the cancelled layout.
  const pickedUp = pickedUpAt !== null;

  // The same sums as GET /driver/trips (history.ts): earned = his net entries of this trip (tip included), cash = trip + tip cash, less Movera's
  // credit for the ride (the trip entry holds the cash of the full price; the credit is not in his hand, also when it is reversed later).
  const sums = await ex
    .selectFrom("earnings_entries")
    .select(sql<string>`coalesce(sum(amount_minor) FILTER (WHERE kind IN (${sql.join(NET_KINDS.map((k) => sql.lit(k)))})), 0)`.as("earned"))
    .select(sql<string>`coalesce(sum(amount_minor) FILTER (WHERE kind = 'tip'), 0)`.as("tip"))
    .select(sql<string>`coalesce(sum(cash_minor) FILTER (WHERE kind IN ('trip', 'tip')), 0) - coalesce(sum(amount_minor) FILTER (WHERE kind = 'movera_credit' AND amount_minor > 0), 0)`.as("cash"))
    .where("driver_id", "=", driverId)
    .where("trip_id", "=", tripId)
    .where("currency", "=", currency)
    .executeTakeFirst();
  const earned = Number(sums?.earned ?? 0);
  const tipEntries = Number(sums?.tip ?? 0);
  const cash = Number(sums?.cash ?? 0);

  // A refund taken from him: the admin's reason as written (he was already told it: finish.refund.driverNotice).
  const refundReasons = (
    await ex.selectFrom("refunds").select(["reason", "created_at"]).where("trip_id", "=", tripId).where("from_driver", "=", true).where("status", "=", "done").orderBy("created_at").execute()
  )
    // One refund is up to three rows (card, paid in the car, credit), written at one moment: its reason once.
    .filter((r, i, all) => !all.slice(0, i).some((x) => x.reason === r.reason && x.created_at.getTime() === r.created_at.getTime()))
    .map((r) => r.reason);

  // ---- money (the driver view of tripProjection, or the row the projection reads)
  const lines = ((view["fareLines"] as Array<{ code: string; amount: Money }> | undefined) ?? []).map((l) => ({ code: l.code, group: lineGroupOf(l.code), amount: l.amount }));
  const sumOf = (group: string) => lines.filter((l) => l.group === group).reduce((a, l) => a + l.amount.amountMinor, 0);
  const fare = asMoney(view["fare"]);
  const debt = asMoney(view["debtCollected"])?.amountMinor ?? 0;
  const keeps = asMoney(view["moveraKeepsNow"]);
  const driverTotal = asMoney(view["driverTotal"]);
  const finish = view["finish"] as { endedEarly?: boolean; endedBy?: string; reasonCode?: string; owedToMovera?: Money; receiptNumber?: string } | undefined;
  const credit = asMoney(view["moveraCredit"])?.amountMinor ?? 0;
  const creditPaid = ended !== null && !row.movera_credit_reversed_at ? credit : 0;
  const refunded = Number(row.refunded_minor ?? 0);
  const paid = isPaidEnd(row) && fare !== undefined;
  // Owner Q6 (2026-12-16): "your earnings" EXCLUDES the tip (the tip is its own row, counted once).
  const earnings = earned - tipEntries;
  // passengerPaid: what the passenger paid for THIS ride, tip excluded: fare (promotion lines included) − Movera's credit
  // paid − refunded − the earlier fee collected for Movera (= the server's riderPaid − tip − debtCollected).
  const passengerPaid = paid ? fare.amountMinor - creditPaid - cardDiscountPaid(row) - refunded - debt : null;
  // Owner 2026-12-16 (replaces Q6's net fee): the "Movera fee" row is Movera's REAL commission on the ride, never net, never
  // negative: fare − debtCollected − driverEarnings (the stored trips.commission_minor + pickup pay + bonus: Movera's own
  // money to him is not taken off it). Refunds, pay changes and Movera's credit do not change it (as the ledger).
  const rideCommission = paid ? moveraCommissionOf(row) : null;
  const waiting = lines.filter((l) => WAITING_CODES.has(l.code)).reduce((a, l) => a + l.amount.amountMinor, 0);
  const adjustments = asMoney(view["driverAdjustments"]);
  const cancellation = view["cancellation"] as { fee?: Money | null; feeStatus?: string } | undefined;
  // A cancel / no-show fee (not a paid ride): the rider's fee and his share; Movera's part = fee − his earnings.
  const cancelFee = !paid && cancellation?.fee && cancellation.fee.amountMinor > 0 ? cancellation.fee : null;

  const summary: Record<string, unknown> = {
    currency,
    earnings: m(earnings, currency),
    earned: m(earned, currency),
    ...(driverTotal ? { driverTotal } : {}),
    lines,
    ...(fare ? { fare, base: m(sumOf("base"), currency), extras: m(sumOf("extras"), currency) } : {}),
    ...(sumOf("discount") !== 0 ? { discount: m(sumOf("discount"), currency) } : {}),
    ...(passengerPaid !== null ? { passengerPaid: m(passengerPaid, currency) } : {}),
    ...(rideCommission !== null ? { moveraCommission: m(rideCommission, currency) } : {}),
    // A cancel / no-show fee: Movera's part is the stored fee part (trips.commission_minor = fee − his share).
    ...(cancelFee ? { cancelFee, moveraCommission: m(Math.max(0, Number(row.commission_minor ?? 0)), currency) } : {}),
    ...(keeps && paid ? { moveraKeepsNow: keeps } : {}),
    ...(creditPaid > 0 ? { moveraCredit: m(creditPaid, currency) } : {}),
    ...(refunded > 0 ? { refunded: m(refunded, currency) } : {}),
    ...(tipEntries !== 0 ? { tip: m(tipEntries, currency) } : {}),
    ...(asMoney(view["pickupPay"]) ? { pickupPay: view["pickupPay"] } : {}),
    ...(asMoney(view["driverBonus"]) ? { driverBonus: view["driverBonus"] } : {}),
    ...(waiting > 0 ? { waiting: m(waiting, currency) } : {}),
    ...(debt > 0 ? { debtCollected: m(debt, currency) } : {}),
    ...(adjustments ? { driverAdjustments: { amount: adjustments, reasons: refundReasons } } : {}),
    ...(cash > 0 ? { cashCollected: m(cash, currency) } : {}),
    ...(finish?.owedToMovera ? { owedToMovera: finish.owedToMovera } : {}),
  };

  const rider = view["rider"] as { firstName?: string } | undefined;
  const driver = view["driver"] as { firstName?: string; vehicle?: { make?: string; model?: string; color?: string; plate?: string } } | undefined;
  const method = row.payment_method ?? "";
  const call = await withCallOpenUntil(ex, row, {});

  // Waybill (owner Q7: the same sheet, filled from here, for every past RIDE; no pickup = no ride = no waybill): full places.
  let waybill: Record<string, unknown> | null = null;
  if (pickedUp) {
    const offer = await ex.selectFrom("offers").select("kind").where("trip_id", "=", tripId).where("driver_id", "=", driverId).where("status", "=", "claimed").orderBy("sent_at", "desc").executeTakeFirst();
    const car = row.vehicle_id ? await ex.selectFrom("vehicles").select(["seats"]).where("vehicle_id", "=", row.vehicle_id).executeTakeFirst() : undefined;
    waybill = {
      ...(row.accepted_at ? { issuedAt: new Date(row.accepted_at).toISOString() } : {}),
      pickup: fullPlace(row.pickup),
      dropoff: fullPlace(row.dropoff),
      stops: ((row.stops as unknown[] | null) ?? []).map(fullPlace).filter((p): p is Place => p !== null),
      ...(driver?.firstName ? { driverFirstName: driver.firstName } : {}),
      ...(driver?.vehicle && Object.keys(driver.vehicle).length ? { vehicle: driver.vehicle } : {}),
      ...(car?.seats ? { seats: Number(car.seats) } : {}),
      ...(offer ? { matchedVia: offer.kind } : {}),
      ...(finish?.receiptNumber ? { receiptNumber: finish.receiptNumber } : {}),
    };
  }

  return {
    tripId: row.trip_id,
    status: row.status,
    kind: row.kind,
    booked: row.kind === "scheduled",
    categoryId: row.category_id,
    createdAt: new Date(row.created_at).toISOString(),
    ...(row.accepted_at ? { acceptedAt: new Date(row.accepted_at).toISOString() } : {}),
    pickedUp,
    ...(pickedUpAt ? { pickedUpAt: pickedUpAt.toISOString() } : {}),
    ...(ended ? { endedAt: ended.toISOString() } : {}),
    ...(pickedUpAt && ended && ended.getTime() >= pickedUpAt.getTime() ? { durationSeconds: Math.round((ended.getTime() - pickedUpAt.getTime()) / 1000) } : {}),
    ...(row.distance_meters !== null && row.distance_meters !== undefined ? { distanceMeters: Number(row.distance_meters) } : {}),
    ...(finish ? { end: { endedEarly: finish.endedEarly === true, ...(finish.endedBy ? { endedBy: finish.endedBy } : {}), ...(finish.reasonCode ? { reasonCode: finish.reasonCode } : {}) } } : {}),
    ...(cancellationShown(view["cancellation"]) ? { cancellation: cancellationShown(view["cancellation"]) } : {}),
    ...(typeof call["callOpenUntil"] === "string" ? { callOpenUntil: call["callOpenUntil"] } : {}),
    ...(pickedUp && view["rideCheck"] ? { rideCheck: view["rideCheck"] } : {}),
    pickup: driverPlace(row.pickup),
    dropoff: driverPlace(row.dropoff),
    stops: ((row.stops as unknown[] | null) ?? []).map((p) => driverPlace(p)).filter((p): p is Place => p !== null),
    ...(rider?.firstName ? { riderFirstName: rider.firstName } : {}),
    ...(typeof view["guestName"] === "string" ? { guestName: view["guestName"] } : {}),
    paymentMethod: method,
    cardNoCollect: isCardMethod(method),
    summary,
    ...(waybill ? { waybill } : {}),
  };
}
