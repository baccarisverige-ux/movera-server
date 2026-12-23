import { sql } from "kysely";
import type { Executor, Trx } from "../db/db.js";
import { moveraCreditOn, moveraDiscountOf } from "../finance/moveraCredit.js";
import { ApiError } from "../http/errors.js";
import { cardDiscountPaid } from "../payments/cardPays.js";
import { zoneCountry } from "../notifications/noticeLanguage.js";
import { TERMINAL } from "../rules/transitions.js";
import { canUse } from "./enrol.js";
import { amountWith, discountableMinor, withinCommission, discountLine, pickDiscount, type AppliedDiscount, type Offer } from "./engine.js";
import { sqlGroups } from "./groupsAdapter.js";
import { checkAtBoard, countHold, discountStillThere, giveBackForNewTime, openHoldOf, placeHold, releaseHold, repriceHold, repricedMinor } from "./holds.js";
import { discountFareLine } from "./ports.js";
import { contractAtLeast } from "../drivers/reminders.js";
import { isCardMethod } from "../payments/cardZone.js";
import { judgedAt } from "./lock.js";
import { freeUsedUpSlots, handOver } from "./handover.js";
import { releaseSlots } from "./slots.js";
import { promotionOffer, runningPromotions } from "./store.js";
import { promotionsEnabled } from "./switch.js";

/**
 * v0.18.213 draft (contract.json#promotions.wiring; Lane B job 2 step b2): the few calls that join the promotions engine
 * to a ride. Each is ONE line in its caller and does nothing when there is no discount, so with the country switch OFF a
 * quote, a booking, a boarding and a trip end are exactly today's:
 *   quote     quotes/service.ts createQuotes        quoteDiscounter   (the discount of each price, stored on the quote)
 *   booking   trips/service.ts createTrip           holdAtBooking     (hold under the promotion's row lock + fare line)
 *   board     trips/ride/steps.ts "board"           boardDiscount     (fraud check, same % and cap again, BEFORE fixMoveraCredit)
 *   paid end  trips/ride/finish.ts creditTrip       settleTripDiscount (count what Movera really credited)
 *   free end  trips/commands.ts applyCommand        releaseTripDiscount (cancel, no driver, no-show: budget and ride back)
 *   clean-up  jobs/housekeeping.ts                  sweepPromotions   (safety net + promotions past their end)
 * Owner rules: Movera never pays from its own pocket (discount = min(percent, cap per ride, Movera's commission on the
 * ride), at the quote and at board here; at the paid end by Lane B's creditAtEnd); every method the zone offers (plan job 3, contract 0.18.247; a card app from DISCOUNT_ANY_METHOD_SINCE on); the wallet pays first, the discount after (D4: the credit is
 * min(discount, fare − wallet), Lane B creditAtEnd); the driver ledger is Lane B's (promotions never write it).
 */

type Money = { amountMinor: number; currency: string };
type Line = { code: string; amount: Money; paidBy?: string };

/** Quote.appliedDiscount (contract 0.18.213): `total` stays the full price; the rider pays total − amount in the car. */
export type QuoteDiscountView = { source: AppliedDiscount["source"]; id: string; amount: Money; percentOff: number; paidBy: "movera" };

const NOT_AVAILABLE = () => new ApiError("conflict", "This offer is no longer available. Ask for a new price.", { reason: "discount_not_available" });

/**
 * Both country switches: CountryRules.promotions.enabled AND CountryRules.moveraCredit.enabled. A discount is only real
 * when Movera credits the driver for it (pay in the car); with the credit off the rider would pay the full fare, so no
 * discount is shown. The settings save refuses promotions on without the credit (switch.ts checkPromotionsNeedCredit).
 */
export async function promotionsOn(ex: Executor, zoneId: string | null): Promise<boolean> {
  const country = await zoneCountry(ex, zoneId);
  if (!(await promotionsEnabled(ex, country))) return false;
  return moveraCreditOn(ex, zoneId);
}

export type QuoteDiscounter = (quote: { quoteId: string; categoryId: string; fareLines: ReadonlyArray<Line>; distanceMeters: number; commissionMinor: number }) => Promise<QuoteDiscountView | null>;

/**
 * Plan job 3 (Fable 1's rule R1 / R14, contract 0.18.247): the discount works with pay in the car and with every card
 * method. An app of an older contract does not show a card price with a discount, so it gets one only for pay in the car.
 */
export const DISCOUNT_ANY_METHOD_SINCE = "0.18.247";
const methodTakesDiscount = (paymentMethod: string, contractVersion: unknown): boolean =>
  paymentMethod === "cash" || (isCardMethod(paymentMethod) && contractAtLeast(contractVersion, DISCOUNT_ANY_METHOD_SINCE));

/**
 * The discount of each price of one POST /quotes, or null when there is nothing to give (switch off, a payment
 * method that takes none, no running promotion the rider can use): then createQuotes does nothing more and the answer is today's.
 * The rider is enrolled on this first qualifying look (enrol.ts); a booked ride is judged at its pickup time.
 */
export async function quoteDiscounter(
  trx: Trx,
  input: { riderId: string; zoneId: string; currency: string; paymentMethod: string | null | undefined; pickupAt: Date | null; now: Date; contractVersion?: unknown },
): Promise<QuoteDiscounter | null> {
  if (input.paymentMethod != null && !methodTakesDiscount(input.paymentMethod, input.contractVersion)) return null;
  if (!(await promotionsOn(trx, input.zoneId))) return null;
  const country = (await zoneCountry(trx, input.zoneId))!;
  const at = judgedAt(input.pickupAt, input.now);
  const groups = sqlGroups(trx);
  const offers: Offer[] = [];
  for (const p of await runningPromotions(trx, country, input.zoneId, input.currency, at)) {
    if (await canUse(trx, groups, p, input.riderId, at)) offers.push(promotionOffer(p));
  }
  if (offers.length === 0) return null;
  return async (quote) => {
    const applied = pickDiscount({ categoryId: quote.categoryId, fareLines: quote.fareLines.map((l) => ({ code: l.code, amountMinor: l.amount.amountMinor })), distanceMeters: quote.distanceMeters, commissionMinor: quote.commissionMinor }, offers);
    if (applied === null) return null;
    await sql`UPDATE quotes SET applied_discount = ${JSON.stringify(applied)}::jsonb WHERE quote_id = ${quote.quoteId}`.execute(trx);
    return { source: applied.source, id: applied.id, amount: { amountMinor: applied.amountMinor, currency: input.currency }, percentOff: applied.percentOff, paidBy: "movera" };
  };
}

const appliedOf = (quote: object): AppliedDiscount | null => (quote as { applied_discount?: AppliedDiscount | null }).applied_discount ?? null;
/** The discount a quote carries, in minor units (0 = none). */
export const quoteDiscountMinor = (quote: object): number => appliedOf(quote)?.amountMinor ?? 0;

/**
 * May this quote be booked with this payment method by this app (R14)? Read only. Asked before a card hold is placed
 * (trips/service.ts prepareBookingHold) and again, by holdAtBooking, in the booking transaction.
 */
export const discountAllowsMethod = (quote: object, paymentMethod: string, contractVersion: unknown): boolean =>
  appliedOf(quote) === null || methodTakesDiscount(paymentMethod, contractVersion);

/** Read only, before a card hold is placed for the lower price: can the quote's discount still be held? True without one. */
export async function discountCanBeHeld(ex: Executor, quote: { zone_id: string }, riderId: string): Promise<boolean> {
  const applied = appliedOf(quote);
  return applied === null || ((await promotionsOn(ex, quote.zone_id)) && (await discountStillThere(ex, applied, riderId)));
}

/**
 * At booking, before the trip row is written: holds the quote's discount (budget and the rider's rides under the
 * promotion's row lock) and returns the trip's fare lines with the discount memo line (Lane B's source). null = the quote
 * had no discount: the caller keeps the quote's lines, today's booking. A discount that can no longer be held (the
 * promotion ended or paused, the budget or the rider's rides are used, a switch went off, an app that may not) refuses the
 * booking with 409 discount_not_available, so the rider never books at a price he was not shown: the app asks a new quote.
 */
export async function holdAtBooking(
  trx: Trx,
  input: { quote: { quote_id: string; zone_id: string; currency: string; expires_at: Date; fare_lines: unknown }; tripId: string; riderId: string; paymentMethod: string; now: Date; contractVersion?: unknown },
): Promise<string | null> {
  const applied = appliedOf(input.quote);
  if (applied === null) return null;
  if (!discountAllowsMethod(input.quote, input.paymentMethod, input.contractVersion)) throw NOT_AVAILABLE();
  if (!(await promotionsOn(trx, input.quote.zone_id))) throw NOT_AVAILABLE();
  const hold = await placeHold(trx, { applied, riderId: input.riderId, quoteId: input.quote.quote_id, tripId: input.tripId, currency: input.quote.currency, expiresAt: input.quote.expires_at, now: input.now });
  if (!hold.ok) throw NOT_AVAILABLE();
  const line = discountLine(applied, input.quote.currency);
  return JSON.stringify([...withoutDiscount(input.quote.fare_lines), ...(line ? [line] : [])]);
}

/**
 * A booked ride moved to a new time (reservations/service.ts rescheduleTrip): the new time is a new price question, so the
 * ride has the discount that price was shown with, or none (Fable 1, 2026-12-22, row L-P10-RESCHEDULE-DISCOUNT). What the
 * ride held goes back first, then the new discount is held by the rule of a booking, with the same 409 when it is gone (the
 * whole move is then undone). Returns the ride's new fare lines, with the discount line.
 */
export async function discountForNewTime(trx: Trx, input: Parameters<typeof holdAtBooking>[1]): Promise<string> {
  await giveBackForNewTime(trx, input.tripId, input.now);
  return (await holdAtBooking(trx, input)) ?? JSON.stringify(withoutDiscount(input.quote.fare_lines));
}

/**
 * The fare lines a move to a new time WILL have (discountForNewTime), read only: nothing is held. The card step of the
 * move sizes its extra hold on them before the transaction (reservations/service.ts prepareReschedule), so "dearer for the
 * card" counts the new time's discount, not the one the ride held. A discount that is not allowed here is left out; one
 * that is then gone in the transaction makes the whole move fail (409) and the prepared hold is dropped.
 */
export async function newTimeLines(ex: Executor, input: { quote: { zone_id: string; fare_lines: unknown; currency: string }; paymentMethod: string; contractVersion?: unknown }): Promise<Line[]> {
  const applied = appliedOf(input.quote);
  const line = applied !== null && discountAllowsMethod(input.quote, input.paymentMethod, input.contractVersion) && (await promotionsOn(ex, input.quote.zone_id)) ? discountLine(applied, input.quote.currency) : null;
  return [...withoutDiscount(input.quote.fare_lines), ...(line ? [line] : [])];
}

function linesOf(fareLines: unknown): Line[] {
  const value = typeof fareLines === "string" ? (JSON.parse(fareLines) as unknown) : fareLines;
  return Array.isArray(value) ? (value as Line[]) : [];
}

/** The part of the price the percent is taken of, in minor units. */
const ridePartOf = (lines: readonly Line[]): number => discountableMinor(lines.map((l) => ({ code: l.code, amountMinor: Number(l.amount.amountMinor) })));

/** The fare lines without Movera's discount memo line. */
function withoutDiscount(fareLines: unknown): Line[] {
  return linesOf(fareLines).filter((l) => !(l.code === "discount" && l.paidBy === "movera"));
}

async function hasOpenHold(ex: Executor, tripId: string): Promise<boolean> {
  return (await sql`SELECT 1 FROM promotion_holds WHERE trip_id = ${tripId} AND state = 'held'`.execute(ex)).rows.length > 0;
}

/**
 * At board, BEFORE fixMoveraCredit: null when the trip holds no discount (the caller changes nothing: today's boarding).
 * Else the trip's fare lines as they must be when Lane B fixes the credit:
 * - rider and driver share a phone, an account or a device → the hold is released and the line dropped (full fare, no credit);
 * - else the line is put back with what is held, which every change of the ride part before boarding already re-priced
 *   (keepTripDiscount): boarding adds only paid waiting, never discounted (R9), so it never raises the discount. It is
 *   still never above the booked % and cap of the ride part or Movera's commission on the ride as it is now
 *   (`commissionMinor`, owner rule 2026-12-11).
 */
export async function boardDiscount(trx: Trx, trip: { trip_id: string; driver_id: string | null }, fareLinesNow: unknown, commissionMinor: number, now: Date): Promise<string | null> {
  if (!(await hasOpenHold(trx, trip.trip_id))) return null;
  const lines = withoutDiscount(fareLinesNow);
  if (trip.driver_id !== null) {
    const check = await checkAtBoard(trx, { tripId: trip.trip_id, driverId: trip.driver_id, now });
    if (!check.ok) {
      console.info(JSON.stringify({ msg: "promotion discount refused at board", tripId: trip.trip_id, reason: check.refused }));
      return JSON.stringify(lines);
    }
  }
  const line = await repriceHold(trx, { tripId: trip.trip_id, newBaseMinor: ridePartOf(lines), mayRise: false, commissionMinor, now });
  return JSON.stringify(line ? [...lines, line] : lines);
}

/**
 * Before boarding, a change that rebuilds the trip's fare lines (a route change, an upgrade, an added stop) would lose
 * the discount memo line until boarding puts it back, and the rider would see the full fare in between. Called by the
 * two writers of a trip (commands.ts applyCommand and touchTrip) with what they are about to write: when new fare lines
 * are written on a trip that is not boarded and holds a discount, the SAME % and cap are applied to the new ride part
 * (never above the budget left or Movera's commission on the new price) and the line is put on the new lines. Nothing
 * is read or changed when no fare lines are written, after boarding, on an end, or when only something beside the ride part
 * moved and the lines carry the line already (a raise: R9).
 */
export async function keepTripDiscount(
  trx: Trx,
  trip: { trip_id: string; boarded_at: Date | null; fare_lines: unknown; commission_minor?: string | number | null },
  set: { fare_lines?: unknown; commission_minor?: unknown } | undefined,
  now: Date,
): Promise<void> {
  if (set === undefined || set.fare_lines === undefined || trip.boarded_at !== null) return;
  if (!(await hasOpenHold(trx, trip.trip_id))) return; // first: without a discount nothing of the lines is read
  const lines = withoutDiscount(set.fare_lines);
  const newBaseMinor = ridePartOf(lines);
  const mayRise = newBaseMinor !== ridePartOf(linesOf(trip.fare_lines));
  if (!mayRise && lines.length < linesOf(set.fare_lines).length) return;
  const line = await repriceHold(trx, { tripId: trip.trip_id, newBaseMinor, mayRise, commissionMinor: Number(set.commission_minor ?? trip.commission_minor ?? 0), now });
  set.fare_lines = JSON.stringify(line ? [...lines, line] : lines);
}

type OpenHold = NonNullable<Awaited<ReturnType<typeof openHoldOf>>>;
/** After boarding nothing raises the discount: what was shown or fixed, what is held, and the booked % and cap of the ride part now. */
const afterBoarding = (hold: OpenHold, shownMinor: number, lines: readonly Line[]): number => Math.max(0, Math.min(shownMinor, hold.heldMinor, amountWith(hold, ridePartOf(lines))));
const withLine = (lines: Line[], amountMinor: number, hold: OpenHold): Line[] => {
  const line = discountFareLine(amountMinor, hold.currency, { type: "promotion", id: hold.sourceId });
  return line ? [...lines, line as Line] : lines;
};

/**
 * The fare lines of a changed route with the discount she gets on it (Fable 1's R2, R9, R16 c), worked out by the rule that
 * the change itself (before boarding: repriceHold) or the end of the ride (after it: discountAtEnd) uses. Read only. No open
 * discount: the lines as they are. After boarding a pay-in-car ride is never above the credit fixed at boarding, a card ride
 * never above what is held; so a change back to the first route gives the first discount back.
 */
export async function routeChangeLines<L extends { code: string; amount: { amountMinor: number } }>(
  ex: Executor,
  trip: { trip_id: string; boarded_at: Date | null; fare_lines: unknown; payment_method: string | null; movera_credit_minor?: string | number | null },
  newLines: readonly L[],
  commissionMinor: number,
): Promise<L[]> {
  const hold = await openHoldOf(ex, trip.trip_id);
  if (hold === null) return [...newLines];
  const lines = withoutDiscount(newLines);
  const newBaseMinor = ridePartOf(lines);
  const amountMinor = trip.boarded_at === null
    ? await repricedMinor(ex, trip.trip_id, { newBaseMinor, mayRise: newBaseMinor !== ridePartOf(linesOf(trip.fare_lines)), commissionMinor })
    : withinCommission(afterBoarding(hold, trip.payment_method === "cash" ? Number(trip.movera_credit_minor ?? moveraDiscountOf(trip.fare_lines)) : hold.heldMinor, lines), commissionMinor);
  return withLine(lines, amountMinor ?? 0, hold) as unknown as L[];
}

/**
 * Every paid end (Fable 1's rule R16 a): the discount is at most the booked % and cap on the ride part as it ended, at most
 * what the ride showed until now, and at most what is held in the budget. The line is put on the ending lines (an early end
 * rebuilds them without it), for every method; the wallet and Movera's commission then lower it (creditEndSet), and what
 * is cut goes back to the budget (settleTripDiscount). Null = no open discount: today's end.
 */
export async function discountAtEnd(ex: Executor, trip: { trip_id: string; fare_lines: unknown }, endingLines: unknown): Promise<{ fareLines: string; ceilingMinor: number } | null> {
  const hold = await openHoldOf(ex, trip.trip_id);
  if (hold === null) return null;
  const lines = withoutDiscount(endingLines ?? trip.fare_lines);
  const ceilingMinor = afterBoarding(hold, moveraDiscountOf(trip.fare_lines), lines);
  return { fareLines: JSON.stringify(withLine(lines, ceilingMinor, hold)), ceilingMinor };
}

/** One promotions step in a savepoint: an error rolls back only the step, never the trip end (the sweep settles it later). */
async function safely(trx: Trx, what: string, tripId: string, run: () => Promise<void>): Promise<void> {
  await sql`SAVEPOINT promotion_step`.execute(trx);
  try {
    await run();
    await sql`RELEASE SAVEPOINT promotion_step`.execute(trx);
  } catch (error) {
    await sql`ROLLBACK TO SAVEPOINT promotion_step`.execute(trx);
    await sql`RELEASE SAVEPOINT promotion_step`.execute(trx);
    console.warn(JSON.stringify({ msg: `promotion ${what} failed`, tripId, error: (error as { code?: string }).code ?? "error" }));
  }
}

/** Test seam: lets a test make a promotions step fail with an error. */
export const wireHooks: { beforeSettle?: () => Promise<void> } = {};

/**
 * The paid end (creditTrip, the one step every paid end goes through), with the credit Movera really wrote for the trip:
 * above 0 the hold is counted with exactly that amount (the budget counts what was paid); 0 (the credit switch off at
 * boarding, a refusal, not pay-in-car) gives the ride and the money back to the promotion.
 */
export async function settleTripDiscount(trx: Trx, tripId: string, creditedMinor: number, now: Date): Promise<void> {
  if (!(await hasOpenHold(trx, tripId))) return;
  await safely(trx, "count", tripId, async () => {
    await wireHooks.beforeSettle?.();
    if (creditedMinor > 0) await countHold(trx, { tripId, creditedMinor, now });
    else await releaseHold(trx, { tripId }, "no_credit", now);
  });
}

/** An end with no Movera credit (cancel, no driver found, no-show, a free end): the held discount goes back. */
export async function releaseTripDiscount(trx: Trx, tripId: string, reason: string, now: Date): Promise<void> {
  if (!(await hasOpenHold(trx, tripId))) return;
  await safely(trx, "release", tripId, async () => {
    await releaseHold(trx, { tripId }, reason, now);
  });
}

const TERMINAL_SQL = sql`(${sql.join([...TERMINAL])})`;

/**
 * The 5-minute job (jobs/housekeeping.ts sweep_promotions), at most `limit` rows a run:
 * 1. a promotion past its end (running or paused) becomes ended, its riders are freed and handed over to another
 *    running promotion they are in the audience of (handover.ts);
 * 2. a hold of a quote that never became a trip, past the quote's expiry, is released;
 * 3. a hold still open on a trip that ended (a step that failed in its savepoint) is settled from the ledger: counted
 *    with the trip's movera_credit entry, or the discount line of a paid card ride (cardPays.ts), else released.
 * Returns how many rows it changed.
 */
export async function sweepPromotions(ex: Executor, now: Date, limit = 500): Promise<number> {
  const trx = ex as Trx;
  const ended = await sql<{ promotion_id: string }>`
    UPDATE promotions SET status = 'ended', paused_reason = NULL, version = version + 1, updated_at = ${now}
    WHERE promotion_id IN (SELECT promotion_id FROM promotions WHERE status IN ('running', 'paused') AND ends_at <= ${now} LIMIT ${limit})
    RETURNING promotion_id`.execute(trx);
  for (const { promotion_id } of ended.rows) await releaseSlots(trx, promotion_id, now);
  // Riders who have used all their rides of a promotion are done with it: freed and handed over (owner decision 2026-12-11).
  let changed = ended.rows.length + (await freeUsedUpSlots(trx, now, limit));
  // The handover (handover.ts): riders freed by an ended promotion move to another running one they are in the audience of.
  changed += await handOver(trx, now, limit);
  const stale = await sql<{ quote_id: string }>`SELECT quote_id FROM promotion_holds WHERE state = 'held' AND trip_id IS NULL AND expires_at < ${now} LIMIT ${limit}`.execute(trx);
  for (const { quote_id } of stale.rows) if (await releaseHold(trx, { quoteId: quote_id }, "expired", now)) changed += 1;
  const open = await sql<{ trip_id: string; credited: string | null; status: string; payment_status: string | null; payment_method: string; fare_lines: unknown[] }>`
    SELECT h.trip_id, t.status, t.payment_status, t.payment_method, t.fare_lines, (SELECT sum(e.amount_minor) FROM earnings_entries e WHERE e.trip_id = h.trip_id AND e.kind = 'movera_credit' AND e.amount_minor > 0) AS credited
    FROM promotion_holds h JOIN trips t ON t.trip_id = h.trip_id
    WHERE h.state = 'held' AND t.status IN ${TERMINAL_SQL} AND t.updated_at < ${new Date(now.getTime() - 5 * 60_000)} LIMIT ${limit}`.execute(trx);
  for (const row of open.rows) {
    const credited = Number(row.credited ?? 0) || cardDiscountPaid(row);
    if (credited > 0) await countHold(trx, { tripId: row.trip_id, creditedMinor: credited, now });
    else await releaseHold(trx, { tripId: row.trip_id }, "trip_ended", now);
    changed += 1;
  }
  return changed;
}
