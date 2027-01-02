import type { FareLine } from "../rules/fare.js";
import { exponentOf, moneyText, type CurrencyCode } from "../rules/money.js";
import { queueTripRefund } from "../payments/rideCard.js";
import { cardNeverPaid, cardPays, noHoldFrom, paidByRider, settlesWithoutHold } from "../payments/cardPays.js";
import { isCardMethod } from "../payments/cardZone.js";
import { creditPartOf } from "../payments/creditPart.js";
import { cardRefundStates, REFUND_GIVEN_BACK_ACTION, refuseIfPaidTwice, setGivenBack } from "../payments/cardRefundOutcome.js";
import { tripTerms } from "../trips/ride.js";
import { notify } from "../notifications/service.js";
import { sql } from "kysely";
import { cardPaidOfFees, correctFee, lockRiderRow } from "../riders/debt.js";
import { closeOpenIntents } from "../payments/stripe.js";
import { commissionOf } from "../rules/commission.js";
import { GROUP_MAX_DRIVERS, pickGroup, pickRadarZone, startRadarZoneSend, stopRadarZoneSend } from "../dispatch/tools.js";
import { boxAround, driversNear } from "../dispatch/nearArea.js";
import { adminCoversZone, type Principal } from "../auth/guard.js";
import { contract } from "../contract/contract.js";
import { liveDocument } from "../config/service.js";
import type { Executor, Trx } from "../db/db.js";
import { lockTrip, type TripRow } from "../db/tripLog.js";
import { addMoneyReachKm, dispatchKm, type DispatchDoc } from "../dispatch/engine.js";
import { addBonus, bonusFor, scopeCovers, sideOfKind, type BonusScope } from "../dispatch/bonusScope.js";
import { freeCandidatesDetailed, refreshOpenOffers, sendAdminOffers, stopSearch, offerView } from "../dispatch/runtime.js";
import { STALE_AFTER_SECONDS } from "../drivers/service.js";
import { offerCounts, offerPlace, positionCounts } from "../drivers/fixAge.js";

import { ApiError, badRequest } from "../http/errors.js";
import { newId } from "../ids.js";
import { TERMINAL, isTripStatus } from "../rules/transitions.js";
import { applyCommand, expectVersion, touchTrip } from "../trips/commands.js";
import { cappedChangeOf, driverTotalOf, tripProjection } from "../trips/projection.js";
import { backToDispatch, completeTrip, credit, fareWithWaiting, markNoShow, refreshOutstanding, releaseDriver } from "../trips/ride.js";
import { FREE_END_COLUMNS } from "../trips/ride/money.js";
import { PAY_TEXT, payChangeMaxOf } from "../trips/finish.js";
import { audit } from "./audit.js";
import { creditWallet } from "../riders/wallet.js";
import { adminUnlockPin } from "../trips/pin.js";
import { registerApprovalHandler, runOrRequest, type PendingApproval } from "./approvals.js";
import { resumTripDay } from "./kpis.js";
import { syncCreditNotes } from "../finance/invoices.js";
import { reassignHeldBooked } from "../reservations/service.js";
import { noticeLanguage } from "../notifications/noticeLanguage.js";
import { noticeTexts } from "../notifications/noticeTexts.js";
import { noticeDriverRefund } from "../notifications/refundDriverNotice.js";
import { driverCarriedShare } from "../finance/driverCarried.js";
import type { SecondFactorProof } from "./secondFactor.js";

/**
 * The admin's trip tools (contract §3, §3.1; owner decisions 30–34): cancel, reassign, direct assign, radar
 * group, no-show, complete, fare corrections, a driver bonus and refunds. Every change is audited.
 */

type Money = { amountMinor: number; currency: string };
type Place = { lat: number; lng: number };

const C = contract as unknown as {
  cancelReasons: { admin: string[] };
  configDefaults: { countries: Record<string, { driverBonus: { defaultLimit: Money; hardMax: Money } }> };
};
const ADMIN_REASONS = C.cancelReasons.admin;
const terminal = (status: string) => isTripStatus(status) && TERMINAL.has(status);

/** The trip, locked, in the admin's zones (403 zone_out_of_scope), at the version the admin saw. */
async function lockForAdmin(trx: Trx, who: Principal, tripId: string, expectedVersion: number): Promise<TripRow> {
  const trip = await lockTrip(trx, tripId);
  if (!adminCoversZone(who, trip.zone_id)) throw new ApiError("forbidden", "This trip is outside your zones.", { reason: "zone_out_of_scope" });
  expectVersion(trip, expectedVersion, "admin");
  return trip;
}

export async function adminTrip(ex: Executor, who: Principal, tripId: string): Promise<TripRow> {
  const trip = await ex.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirst();
  if (!trip) throw new ApiError("not_found", "No such trip.", { reason: "trip_not_found" });
  if (!adminCoversZone(who, trip.zone_id)) throw new ApiError("forbidden", "This trip is outside your zones.", { reason: "zone_out_of_scope" });
  return trip;
}

function sameCurrency(trip: TripRow, money: Money | undefined, what: string) {
  if (money && money.currency !== trip.currency) throw badRequest(`${what} must be in ${trip.currency}.`, "currency_mismatch");
}

/* ---------------------------------------------------------------- driver bonus limits */

/** DriverAppConfig.driverBonus of the zone, else the country default (SE 200 kr, at most 1 000 kr). */
async function bonusLimit(ex: Executor, trip: TripRow): Promise<number> {
  const live = await liveDocument<{ driverBonus?: { defaultLimit?: Money; hardMax?: Money } }>(ex, "driver_app_config", trip.zone_id);
  const zone = await ex.selectFrom("zones").select("country").where("zone_id", "=", trip.zone_id).executeTakeFirst();
  const fallback = C.configDefaults.countries[zone?.country ?? "SE"]?.driverBonus ?? C.configDefaults.countries["SE"]!.driverBonus;
  const own = live?.document.driverBonus;
  // A limit in another currency than the ride's counts as missing, as in the other limits (finish.ts payChangeMaxOf).
  const limit = (own?.defaultLimit?.currency === trip.currency ? own.defaultLimit : fallback.defaultLimit).amountMinor;
  const hardMax = (own?.hardMax?.currency === trip.currency ? own.hardMax : fallback.hardMax).amountMinor;
  return Math.min(limit, hardMax);
}

/**
 * Every bonus on a trip counts toward its limit: the bonus waiting on the trip plus what was already paid out on
 * it (lost drivers, or the bonus paid at completion, which is the same money then).
 */
async function bonusSoFar(ex: Executor, trip: TripRow, scope: BonusScope = "both"): Promise<number> {
  // Owner bug 2026-11-01: money waiting for one kind of offer counts only against that kind (the driver gets one of them).
  const waiting = scope === "both" ? Number(trip.driver_bonus_minor ?? 0) : bonusFor(trip, scope);
  const paid = await ex.selectFrom("earnings_entries").select((eb) => eb.fn.coalesce(eb.fn.sum<string>("amount_minor"), sql<string>`0`).as("n")).where("trip_id", "=", trip.trip_id).where("kind", "=", "bonus").executeTakeFirstOrThrow();
  return (trip.status === "completed" ? 0 : waiting) + Number(paid.n);
}

/** A trip's fare is never below 0 (audit Phase 4, P4-3: a negative fare made negative driver earnings). */
/* ---------------------------------------------------------------- the admin types the driver's pay (S5 J6) */

/**
 * v0.18.82 S5 J6 (contract.json#moneyBase.adminFare; owner Q-M7 "If admin increase fare it's only for the driver side !!
 * The rider pay same amount when booked", Q-S5-8 "Admin types driver pay"): the old `fare` (a rider price in admins
 * before v0.18.82) is refused and never read as a pay, so an older admin can never pay a wrong amount by mistake.
 */
function refuseOldFare(body: { fare?: unknown }) {
  if (body.fare !== undefined) throw badRequest("Type the driver's pay (driverPay); the rider's price cannot be changed.", "fare_is_driver_pay");
}

/** The driver's pay on the trip without the tip (owner 2026-11-13 "No, without tip": the tip stays on top). */
const payWithoutTip = (row: TripRow): number => driverTotalOf(row) - Number((row.tip as { amount?: Money } | null)?.amount?.amountMinor ?? 0);

/**
 * The change the admin's typed pay makes: driverPay − the pay now. Checked like a driver-pay change (owner "The change"):
 * its size at most CountryRules.driverPayChangeMax (TN 100 DT), the pay never below 0.
 */
async function driverPayChange(ex: Executor, row: TripRow, driverPay: Money): Promise<number> {
  sameCurrency(row, driverPay, "The driver's pay");
  const before = payWithoutTip(row);
  if (driverPay.amountMinor < 0) throw badRequest(PAY_TEXT.belowZero(before, row.currency), "driver_pay_below_zero");
  const change = driverPay.amountMinor - before;
  const max = await payChangeMaxOf(ex, row.zone_id, row.currency);
  if (Math.abs(change) > max) throw badRequest(PAY_TEXT.atMost(max, row.currency), "driver_pay_above_max");
  return change;
}

async function checkBonus(ex: Executor, trip: TripRow, amount: Money, scope: BonusScope = "both") {
  sameCurrency(trip, amount, "The bonus");
  if (amount.amountMinor <= 0) throw badRequest("The bonus must be more than 0.", "invalid_amount");
  let limit = await bonusLimit(ex, trip);
  // Owner C (v0.18.19 liveFixes.raiseFare): a booked ride's raise is the same call and the same limit as a live ride;
  // the zone's Book later switch and highest raise (DriverAppConfig.reservations.raiseFare / raiseMax) apply on top.
  if (trip.kind === "scheduled") {
    const doc = await liveDocument<{ reservations?: { raiseFare?: unknown; raiseMax?: unknown } }>(ex, "driver_app_config", trip.zone_id);
    const resv = doc?.document.reservations ?? {};
    if (resv.raiseFare === false) throw new ApiError("forbidden", "Raising the driver's fare of a booked ride is switched off in this zone.", { reason: "raise_off" });
    if (typeof resv.raiseMax === "number" && Number.isFinite(resv.raiseMax) && resv.raiseMax >= 0) limit = Math.min(limit, Math.round(resv.raiseMax * 10 ** exponentOf(trip.currency as CurrencyCode)));
  }
  if ((await bonusSoFar(ex, trip, scope)) + amount.amountMinor > limit) {
    throw badRequest(`A trip can carry at most ${moneyText({ amountMinor: limit, currency: trip.currency as CurrencyCode })} of bonus; adjust the limit in Pricing.`, "bonus_over_limit");
  }
}

/**
 * v0.18.90 BQ-M21 (contract.json#moneyBase.lostDriverPaid): the lost-driver payment (checked by bonusNow) is kept on the
 * trip BEFORE the trip's command, so the command's projection and stored event already take it off what Movera keeps.
 */
async function keepLostDriverPay(trx: Trx, trip: TripRow, bonus: Money | undefined) {
  if (!bonus) return;
  await trx.updateTable("trips").set({ lost_driver_paid_minor: sql`lost_driver_paid_minor + ${bonus.amountMinor}` }).where("trip_id", "=", trip.trip_id).execute();
}

async function checkLostDriverPay(trx: Trx, trip: TripRow, bonus: Money) {
  if (!trip.driver_id) throw badRequest("This trip has no driver to pay.", "no_driver");
  await checkBonus(trx, trip, bonus);
}

/**
 * v0.18.298 (contract.json#adminApproval.partB.bonusInside): a bonus inside assign / radar group / cancel / reassign meets
 * the money gate here, after the version and the bonus rules were checked. true = give it now; false = it waits for a
 * second admin (filed by the gate) and the action goes on without it. The routes pass the gate (moneyApprovals.ts).
 */
export type HeldBonus = { amount: Money; applyTo?: BonusScope; priority?: boolean; lostDriverId?: string };
export type BonusGate = (trip: TripRow, bonus: HeldBonus) => Promise<boolean>;

async function bonusNow(trip: TripRow, body: { driverBonus?: Money; bonusGate?: BonusGate }, check: (amount: Money) => Promise<void>, about: Omit<HeldBonus, "amount">): Promise<Money | undefined> {
  if (!body.driverBonus) return undefined;
  await check(body.driverBonus);
  return !body.bonusGate || (await body.bonusGate(trip, { amount: body.driverBonus, ...about })) ? body.driverBonus : undefined;
}

/**
 * v0.18.298: a waiting cancel / reassign bonus was approved: the driver who LOST the trip is paid, whoever has the trip
 * now and whether or not it ended (the Driver bonus button would pay the next driver, or refuse an ended trip).
 */
export async function adminLostDriverBonus(trx: Trx, who: Principal, tripId: string, body: { expectedVersion: number; amount: Money; lostDriverId: string }, now: Date): Promise<TripRow> {
  const trip = await lockForAdmin(trx, who, tripId, body.expectedVersion);
  await checkBonus(trx, trip, body.amount);
  const updated = await touchTrip(trx, trip, { lost_driver_paid_minor: Number(trip.lost_driver_paid_minor ?? 0) + body.amount.amountMinor }, now);
  await payLostDriver(trx, { ...updated, driver_id: body.lostDriverId }, body.amount, now);
  await audit(trx, { adminId: who.subjectId, action: "trip.driver_bonus", targetType: "trip", targetId: tripId, zoneId: trip.zone_id, detail: { amount: body.amount, lostDriverId: body.lostDriverId }, at: now });
  return updated;
}

/** Movera's money for the driver who lost the trip (owner decisions 32, 33): a bonus entry, at once (after keepLostDriverPay). */
async function payLostDriver(trx: Trx, trip: TripRow, bonus: Money | undefined, now: Date) {
  if (!bonus || !trip.driver_id) return;
  await credit(trx, { driverId: trip.driver_id, tripId: trip.trip_id, kind: "bonus", currency: trip.currency, amount: bonus.amountMinor }, now);
  // v0.18.82 S5 J5: the bonus entry counts on the trip's day; an older stored day is re-summed now.
  await resumTripDay(trx, trip.trip_id, now);
}

/** The audit line of an action whose bonus waits says so. */
const heldDetail = (body: { driverBonus?: Money }, given: Money | undefined) => (body.driverBonus && !given ? { driverBonusWaiting: body.driverBonus } : {});

/* ---------------------------------------------------------------- cancel, reassign */

type ReasonBody = { expectedVersion: number; reasonCode: string; note: string; driverBonus?: Money; bonusGate?: BonusGate };

export async function adminCancel(trx: Trx, who: Principal, tripId: string, body: ReasonBody, now: Date): Promise<TripRow> {
  if (!ADMIN_REASONS.includes(body.reasonCode)) throw badRequest(`${body.reasonCode} is not an admin reason.`, "invalid_reason_code");
  const trip = await lockForAdmin(trx, who, tripId, body.expectedVersion);
  // The rider pays nothing (owner decision 33); the admin's note stays in the audit.
  const cancellation = { actor: "admin", reasonCode: body.reasonCode, at: now.toISOString(), fee: null };
  const driverBonus = await bonusNow(trip, body, (amount) => checkLostDriverPay(trx, trip, amount), { lostDriverId: trip.driver_id! });
  await keepLostDriverPay(trx, trip, driverBonus);
  // S5 J6 (owner 2026-11-13): an end without a paid ride follows only the cancel-fee rules; the admin's change is dropped.
  const cancelled = await applyCommand(trx, trip, { command: "cancel", actor: "admin", now, set: { ...FREE_END_COLUMNS, cancellation: JSON.stringify(cancellation), ended_by_command: "cancel", ended_at: now, search_step: null, driver_adjustments_minor: 0 } });
  await stopSearch(trx, cancelled, now);
  await payLostDriver(trx, trip, driverBonus, now);
  await releaseDriver(trx, trip.driver_id, now);
  await audit(trx, { adminId: who.subjectId, action: "trip.cancel", targetType: "trip", targetId: tripId, zoneId: trip.zone_id, detail: { reasonCode: body.reasonCode, note: body.note, from: trip.status, driverId: trip.driver_id, driverBonus: driverBonus ?? null, ...heldDetail(body, driverBonus) }, at: now });
  return cancelled;
}

export async function adminReassign(trx: Trx, who: Principal, tripId: string, body: ReasonBody, now: Date): Promise<TripRow> {
  if (!ADMIN_REASONS.includes(body.reasonCode)) throw badRequest(`${body.reasonCode} is not an admin reason.`, "invalid_reason_code");
  const trip = await lockForAdmin(trx, who, tripId, body.expectedVersion);
  const driverBonus = await bonusNow(trip, body, (amount) => checkLostDriverPay(trx, trip, amount), { lostDriverId: trip.driver_id! });
  await keepLostDriverPay(trx, trip, driverBonus);
  await payLostDriver(trx, trip, driverBonus, now);
  // v0.18.50 §72 (L6): a booked ride a driver holds goes back to the list like Unassign (he is not barred from it).
  const back = trip.kind === "scheduled" && trip.status === "accepted" && trip.next_after_trip_id === null
    ? await reassignHeldBooked(trx, trip, now)
    : await backToDispatch(trx, trip, { command: "reassign", actor: "admin", now });
  await audit(trx, { adminId: who.subjectId, action: "trip.reassign", targetType: "trip", targetId: tripId, zoneId: trip.zone_id, detail: { reasonCode: body.reasonCode, note: body.note, from: trip.status, driverId: trip.driver_id, driverBonus: driverBonus ?? null, ...heldDetail(body, driverBonus) }, at: now });
  return back;
}

/* ---------------------------------------------------------------- assign, radar group, bonus */

type OfferBody = { expectedVersion: number; note?: string; driverBonus?: Money; priority?: boolean; applyTo?: BonusScope; bonusGate?: BonusGate };

/** The kinds a send's money is for: what the admin chose, else the kind of this send (exclusive or radar). */
const sendScope = (body: OfferBody, kind: "assigned" | "radar"): BonusScope => body.applyTo ?? (kind === "radar" ? "radar" : "exclusive");

async function withBonus(trx: Trx, trip: TripRow, bonus: Money | undefined, priority: boolean | undefined, scope: BonusScope): Promise<TripRow> {
  if (!bonus && priority === undefined) return trip;
  await trx.updateTable("trips").set(addBonus(trip, bonus?.amountMinor ?? 0, scope, priority)).where("trip_id", "=", trip.trip_id).execute();
  return trx.selectFrom("trips").selectAll().where("trip_id", "=", trip.trip_id).executeTakeFirstOrThrow();
}

async function offerTo(trx: Trx, who: Principal, tripId: string, driverIds: string[], kind: "assigned" | "radar", body: OfferBody, now: Date, extra: { seconds?: number; detail?: Record<string, unknown> } = {}) {
  let trip = await lockForAdmin(trx, who, tripId, body.expectedVersion);
  // Locked once a driver accepted (contract.json#adminDispatch.lockedStatuses): the transition table says so.
  const scope = sendScope(body, kind);
  const before = trip;
  const driverBonus = await bonusNow(before, body, (amount) => checkBonus(trx, before, amount, scope), { applyTo: scope, ...(body.priority !== undefined ? { priority: body.priority } : {}) });
  // Priority chosen with a bonus that waits, waits with it, as on the Driver bonus button.
  const priority = body.driverBonus && !driverBonus ? undefined : body.priority;
  trip = await withBonus(trx, before, driverBonus, priority, scope);
  trip = await applyCommand(trx, trip, { command: "assign", actor: "admin", now });
  // Same path as "Add money": every open offer of the trip shows the new money / Priority badge at once (offer_updated).
  if (driverBonus || priority !== undefined) await refreshOpenOffers(trx, trip, now, scope);
  const sent = await sendAdminOffers(trx, trip, driverIds, kind, now, extra.seconds);
  await audit(trx, { adminId: who.subjectId, action: kind === "assigned" ? "trip.assign" : "trip.radar_group", targetType: "trip", targetId: tripId, zoneId: trip.zone_id, detail: { driverIds, note: body.note ?? null, driverBonus: driverBonus ?? null, ...heldDetail(body, driverBonus), ...(driverBonus || priority !== undefined ? { applyTo: scope } : {}), priority: priority ?? null, groupId: sent.groupId, sentTo: sent.offers.map((o) => o["driverId"]), refreshed: sent.kept.map((o) => o["driverId"]), skipped: sent.skipped, ...(extra.detail ?? {}) }, at: now });
  // A driver who already saw the trip keeps that offer: it is listed with the new ones (no shape change; the admin counts
  // the offers outside groupId as refreshed).
  return { trip, ...sent, offers: [...sent.offers, ...sent.kept] };
}

export async function adminAssign(trx: Trx, who: Principal, tripId: string, body: OfferBody & { driverId: string }, now: Date): Promise<TripRow> {
  const sent = await offerTo(trx, who, tripId, [body.driverId], "assigned", body, now);
  // v0.18.26 (owner "Yes, respect it"): the driver switched this category off in Ride preferences; say so to the admin.
  if (sent.offers.length === 0 && sent.skipped.some((s) => s.reason === "category_switched_off")) {
    throw new ApiError("invalid_transition", "This driver switched this ride type off in his ride preferences.", { reason: "category_switched_off" });
  }
  return sent.trip;
}

export async function adminRadarGroup(trx: Trx, who: Principal, tripId: string, body: OfferBody & { driverIds?: string[]; groupId?: string; radarZoneId?: string; ruleId?: string }, now: Date) {
  // v0.18.6 (G4-F3, F4, contract.json#adminDispatch.radarGroup.v0186): exactly one of driverIds, groupId, radarZoneId + ruleId.
  const ways = [body.driverIds !== undefined, body.groupId !== undefined, body.radarZoneId !== undefined || body.ruleId !== undefined].filter(Boolean).length;
  if (ways !== 1 || (body.radarZoneId === undefined) !== (body.ruleId === undefined)) throw badRequest("Give driverIds, or groupId, or radarZoneId with ruleId.", "radar_group_target");
  if (body.driverIds !== undefined) {
    if (body.driverIds.length === 0) throw badRequest("Give at least one driver.", "invalid_body");
    if (new Set(body.driverIds).size !== body.driverIds.length) throw badRequest("Each driver once.", "duplicate_driver");
    const sent = await offerTo(trx, who, tripId, body.driverIds, "radar", body, now);
    return { groupId: sent.groupId!, tripId, offers: sent.offers, skipped: sent.skipped, expiresAt: sent.expiresAt.toISOString(), projection: tripProjection(sent.trip, "admin"), pickedFrom: "drivers" };
  }
  const trip = await lockForAdmin(trx, who, tripId, body.expectedVersion);
  if (body.groupId !== undefined) {
    const ids = await pickGroup(trx, who, trip, body.groupId, now);
    const sent = await offerTo(trx, who, tripId, ids, "radar", body, now, { detail: { driverGroupId: body.groupId } });
    return { groupId: sent.groupId!, tripId, offers: sent.offers, skipped: sent.skipped, expiresAt: sent.expiresAt.toISOString(), projection: tripProjection(sent.trip, "admin"), pickedFrom: "group" };
  }
  const picked = await pickRadarZone(trx, who, trip, body.radarZoneId!, body.ruleId!, now);
  if (picked.ids.length === 0) {
    // repeat on and nobody free inside yet: the first round waits for the next interval.
    const expiresAt = new Date(now.getTime() + picked.rule.seconds * 1000);
    const send = await startRadarZoneSend(trx, who, trip, picked, expiresAt, now);
    await audit(trx, { adminId: who.subjectId, action: "trip.radar_group", targetType: "trip", targetId: tripId, zoneId: trip.zone_id, detail: { driverIds: [], radarZoneId: body.radarZoneId, ruleId: body.ruleId, repeat: true, note: body.note ?? null }, at: now });
    return { groupId: send.sendId, tripId, offers: [], expiresAt: expiresAt.toISOString(), projection: tripProjection(trip, "admin"), pickedFrom: "radar_zone", radarZoneSend: send };
  }
  const sent = await offerTo(trx, who, tripId, picked.ids, "radar", body, now, { seconds: picked.rule.seconds, detail: { radarZoneId: body.radarZoneId, ruleId: body.ruleId, repeat: picked.rule.repeat } });
  const send = await startRadarZoneSend(trx, who, sent.trip, picked, sent.expiresAt, now);
  return { groupId: sent.groupId!, tripId, offers: sent.offers, skipped: sent.skipped, expiresAt: sent.expiresAt.toISOString(), projection: tripProjection(sent.trip, "admin"), pickedFrom: "radar_zone", radarZoneSend: send };
}

export async function adminStopRadarZone(trx: Trx, who: Principal, tripId: string, body: { note?: string }, now: Date) {
  const trip = await lockTrip(trx, tripId);
  if (!adminCoversZone(who, trip.zone_id)) throw new ApiError("forbidden", "This trip is outside your zones.", { reason: "zone_out_of_scope" });
  return stopRadarZoneSend(trx, who, trip, body.note, now);
}

/** "Add money to trip": Movera pays it; open offers show the new money at once. */
/** Live fix 2026-11-02: skipped counts free drivers left out (expired = let an offer of this trip go / declined;
 * busy = refused when sent; far = beyond reachKm, the widest reach used, null = no limit). Counts are drivers, each
 * once: expired/far = the larger of the kinds looked at (same nearby drivers), busy = the sum over the sends (Both sends
 * Exclusive and Radar to different drivers). */
export type MoneySend = { exclusiveTo: string | null; radarTo: string[]; skipped: { expired: number; busy: number; far: number }; reachKm: number | null };

/**
 * Owner decision 2026-11-01 (driver-g5.md): Add money with an explicit applyTo puts the money in front of drivers NOW.
 * Exclusive: no exclusive offer out → an exclusive offer (with the money) to the nearest free driver. Radar: the trip's
 * open exclusive offers become radar offers, and with no radar offer out the nearest free drivers (up to the radar
 * group size) get one. Both: exclusive to the nearest, radar to the others, at the same time. Same rules and timers as
 * the admin's own Exclusive / Radar sends (sendAdminOffers); a driver who cannot take it is skipped.
 */
async function sendWithMoney(trx: Trx, trip: TripRow, scope: BonusScope, now: Date): Promise<MoneySend> {
  const done: MoneySend = { exclusiveTo: null, radarTo: [], skipped: { expired: 0, busy: 0, far: 0 }, reachKm: null };
  const open = await trx.selectFrom("offers").select(["driver_id", "kind"]).where("trip_id", "=", trip.trip_id).where("status", "=", "open").where("expires_at", ">", now).execute();
  const dispatch = await liveDocument<DispatchDoc>(trx, "dispatch", trip.zone_id);
  // Same drivers the automatic dispatch would ask (checker 2026-11-01), in-zone first then nearest, within the zone's
  // own reach for each kind (mode steps, limits.maxPickupKm / maxPickupEtaMin; owner rule 16).
  const reaches: number[] = [];
  const nearFor = async (mode: "exclusive" | "radar") => {
    const reach = addMoneyReachKm(dispatch?.document, mode);
    reaches.push(reach);
    const found = await freeCandidatesDetailed(trx, trip, now, reach);
    done.skipped.expired = Math.max(done.skipped.expired, found.expired);
    done.skipped.far = Math.max(done.skipped.far, found.far);
    return found.ids;
  };
  const nearExclusive = scopeCovers(scope, "exclusive") ? await nearFor("exclusive") : [];
  const nearRadar = scopeCovers(scope, "radar") ? await nearFor("radar") : [];
  const widest = reaches.length ? Math.max(...reaches) : Infinity;
  done.reachKm = Number.isFinite(widest) ? widest : null;
  const send = async (ids: string[], kind: "assigned" | "radar") => {
    if (!ids.length) return [] as string[];
    try {
      const sent = await sendAdminOffers(trx, trip, ids, kind, now);
      done.skipped.busy += sent.skipped.length;
      return ids.filter((id) => !sent.skipped.some((x) => x.driverId === id));
    } catch (error) {
      if (error instanceof ApiError && error.code === "conflict") { done.skipped.busy += ids.length; return []; }
      throw error;
    }
  };
  if (scopeCovers(scope, "exclusive") && !open.some((o) => sideOfKind(o.kind) === "exclusive")) {
    // The nearest free one; if he is refused (skipped), the next one by distance.
    for (const id of nearExclusive) {
      done.exclusiveTo = (await send([id], "assigned"))[0] ?? null;
      if (done.exclusiveTo) break;
    }
  }
  if (scopeCovers(scope, "radar")) {
    const convert = scope === "radar" ? open.filter((o) => sideOfKind(o.kind) === "exclusive").map((o) => o.driver_id) : [];
    const fresh = open.some((o) => sideOfKind(o.kind) === "radar") ? [] : nearRadar.filter((id) => id !== done.exclusiveTo && !open.some((o) => o.driver_id === id));
    const ids = [...new Set([...convert, ...fresh])].slice(0, GROUP_MAX_DRIVERS);
    done.radarTo = await send(ids, "radar");
  }
  return done;
}

export async function adminDriverBonus(trx: Trx, who: Principal, tripId: string, body: { expectedVersion: number; amount: Money; priority?: boolean; note?: string; applyTo?: BonusScope; moneyOnly?: boolean }, now: Date): Promise<TripRow & { moneySend?: MoneySend }> {
  const trip = await lockForAdmin(trx, who, tripId, body.expectedVersion);
  if (["cancelled_by_rider", "cancelled_by_driver", "cancelled_by_admin", "cancelled_by_system", "expired", "failed", "no_show"].includes(trip.status)) {
    throw new ApiError("invalid_transition", "This trip is over; pay a lost driver with the cancel or reassign bonus.", { reason: "trip_over", projection: tripProjection(trip, "admin") });
  }
  // Owner bug 2026-11-01: "Apply to: Exclusive" is for exclusive offers only (radar offers keep their money); a trip
  // a driver already took gets it whatever the scope (it is his trip now). Old callers without applyTo: both.
  const taken = Boolean(trip.driver_id) && !["requested", "searching", "offered"].includes(trip.status);
  const scope: BonusScope = taken ? "both" : body.applyTo ?? "both";
  await checkBonus(trx, trip, body.amount, scope);
  const columns = addBonus(trip, body.amount.amountMinor, scope, body.priority);
  // On a taken trip the money is his: driver_bonus_minor grows by the amount (not the max of the two kinds).
  const bonus = taken ? Number(trip.driver_bonus_minor ?? 0) + body.amount.amountMinor : columns.driver_bonus_minor;
  // v0.18.87 BQ-M19 (contract.json#moneyBase.commission + bonusOutsideCommission): after the paid end the commission is
  // what Movera kept at the end and is never rewritten; the bonus is a later pay change (its own entry below, in
  // driverBonus / driverTotal, lower moneySplit.movera and moveraEarnings). Before the paid end it is inside commission.
  // (addBonus's commission_minor is the before-the-end recompute, so it is replaced here too.)
  const commission = trip.status === "completed" ? trip.commission_minor : commissionOf(Number(trip.fare_minor), trip.fare_lines, Number(trip.driver_earnings_minor ?? 0), Number(trip.pickup_pay_minor ?? 0), bonus);
  const updated = await touchTrip(trx, trip, { ...columns, driver_bonus_minor: bonus, commission_minor: commission }, now);
  // A completed trip's earnings are already written: the bonus is its own entry now.
  if (updated.status === "completed" && updated.driver_id) {
    await credit(trx, { driverId: updated.driver_id, tripId, kind: "bonus", currency: trip.currency, amount: body.amount.amountMinor }, now);
    // v0.18.82 S5 J5: the trip's (older, stored) day is re-summed now.
    await resumTripDay(trx, tripId, now);
  }
  await refreshOpenOffers(trx, updated, now, scope);
  // Only a caller that chose a kind gets the immediate send (older callers: money only, as before). moneyOnly (v0.18.298): a
  // bonus that waited beside an assign / radar send; its offers already went out, so the approval never sends another.
  let current = updated;
  let moneySend: MoneySend | undefined;
  if (!taken && body.applyTo && !body.moneyOnly && ["searching", "offered"].includes(updated.status)) {
    // Live test 2026-11-01: nobody free → no offer went out, so the trip keeps its waiting status (searching) for the
    // automatic dispatch; it becomes offered only when an offer was really sent.
    moneySend = await sendWithMoney(trx, updated, scope, now);
    current = await trx.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    if (moneySend.exclusiveTo || moneySend.radarTo.length) current = await applyCommand(trx, current, { command: "assign", actor: "admin", now });
  }
  await audit(trx, { adminId: who.subjectId, action: "trip.driver_bonus", targetType: "trip", targetId: tripId, zoneId: trip.zone_id, detail: { amount: body.amount, applyTo: scope, total: bonus, note: body.note ?? null, ...(moneySend ? { sent: moneySend } : {}) }, at: now });
  return moneySend ? Object.assign(current, { moneySend }) : current;
}

/* ---------------------------------------------------------------- no-show, complete */

export async function adminNoShow(trx: Trx, who: Principal, tripId: string, body: { expectedVersion: number; note: string; waiveFee?: boolean }, now: Date): Promise<TripRow> {
  const trip = await lockForAdmin(trx, who, tripId, body.expectedVersion);
  // v0.18.19 (contract.json#bookLater.liveFixes.noShowTime, live test HIGH 1): a booked ride is a no-show only after its
  // pickup time plus its no-show wait; before that the rider has not missed anything.
  if (trip.kind === "scheduled" && trip.scheduled_at) {
    const wait = Number(tripTerms(trip)?.["noShowAfterMin"] ?? 0);
    // v0.18.51 §73 (contract.json#bookedRide0_18_51.noShow): once the driver arrived, the trip's own no-show time
    // (noShowAfterMin after the later of arrival and pickup time); the pickup time + the wait stays the earliest.
    const arrivedNoShowAt = Date.parse((trip.waiting as { noShowAt?: string } | null)?.noShowAt ?? "");
    const from = Math.max(trip.scheduled_at.getTime() + (Number.isFinite(wait) ? wait : 0) * 60_000, Number.isFinite(arrivedNoShowAt) ? arrivedNoShowAt : 0);
    if (now.getTime() < from) throw new ApiError("conflict", "A booked ride can be marked a no-show only after its pickup time and the waiting time.", { reason: "no_show_too_early", projection: tripProjection(trip, "admin") });
  }
  const ended = await markNoShow(trx, trip, "admin", body.waiveFee === true, now);
  await audit(trx, { adminId: who.subjectId, action: "trip.no_show", targetType: "trip", targetId: tripId, zoneId: trip.zone_id, detail: { note: body.note, waiveFee: body.waiveFee === true, from: trip.status }, at: now });
  return ended;
}

/**
 * v0.18.8 (contract.json#arrivedWaiting.reverseNoShow; owner G6 decision 3 + decision 34): the admin reverses a no-show with
 * a reason. The status stays no_show (terminal); cancellation.reversal; an owed fee is waived, a paid one refunded to the
 * wallet; the fare becomes 0; the driver keeps his share unless takeBackDriverShare (an earnings adjustment of − share).
 * Again on a reversed trip: the trip as it is, nothing changes.
 */
export async function adminReverseNoShow(trx: Trx, who: Principal, tripId: string, body: { expectedVersion: number; reason: string; takeBackDriverShare?: boolean }, now: Date): Promise<TripRow> {
  await lockRiderOfTrip(trx, tripId); // v0.18.136 lock order: the rider before the trip (the Stripe webhook's order)
  const trip = await lockTrip(trx, tripId);
  if (!adminCoversZone(who, trip.zone_id)) throw new ApiError("forbidden", "This trip is outside your zones.", { reason: "zone_out_of_scope" });
  const cancellation = (trip.cancellation ?? {}) as Record<string, unknown> & { reversal?: unknown; driverShare?: Money; fee?: Money | null };
  if (trip.status === "no_show" && cancellation.reversal) return trip;
  if (trip.status !== "no_show") throw new ApiError("invalid_transition", "Only a no-show can be reversed.", { reason: "not_a_no_show", projection: tripProjection(trip, "admin") });
  expectVersion(trip, body.expectedVersion, "admin");
  const takeBack = body.takeBackDriverShare === true;
  const fee = await trx.selectFrom("rider_fees").selectAll().where("trip_id", "=", trip.trip_id).forUpdate().executeTakeFirst();
  let feeStatus = cancellation["feeStatus"] as string | undefined;
  let refunded = false;
  if (fee && fee.status === "owed") {
    // S5 J8 (debtModel.adminCorrections): a wallet correction entry, no fee_on_running_trip refusal any more.
    await correctFee(trx, fee, now);
    await trx.updateTable("rider_fees").set({ status: "waived", settled_at: now, settled_in_wallet: true }).where("trip_id", "=", trip.trip_id).execute();
    await closeOpenIntents(trx, "rider_fee", [trip.trip_id]);
    await flagCardPaymentsForRefund(trx, trip.trip_id); // v0.18.136: card money of a waived fee goes back by card
    await refreshOutstanding(trx, trip.rider_id, now);
    feeStatus = "waived";
  } else if (fee && fee.status === "paid" && trip.card_state) {
    // Fable re-review (MUST): a card ride's fee was taken from the card hold (chargeRiderFee), never the wallet. Held
    // (not captured yet): the fare goes to 0 below, so the card job releases the hold and takes nothing. Captured or a
    // card debt: the debt is waived first and what the card really took goes back to the card (queued); never the wallet.
    if (trip.card_state !== "held") await queueTripRefund(trx, trip, Number(fee.amount_minor), now);
    await trx.updateTable("rider_fees").set({ status: trip.card_state === "held" ? "waived" : "refunded", settled_at: now, settled_in_wallet: false }).where("trip_id", "=", trip.trip_id).execute();
    feeStatus = "waived";
    refunded = trip.card_state !== "held";
  } else if (fee && fee.status === "paid") {
    // v0.18.136 (money review 4): the part paid by card goes back by card, never also into the wallet: those payments
    // are flagged paidTwice (overpaid = what they took off) for the admin's Refund; the wallet gets the rest only.
    // Review of 2c918ac6 (1): only the succeeded payments go back by card (flagged); what a refunded or refund-pending
    // payment settled was not given back, so it goes to the wallet with the rest.
    // L-REFUND-SAME-METHOD H3: a payment that was NOT paid twice and is refunded at Stripe (refund_pending or refunded)
    // gave the fee itself back by card already; counted as given back, so it never goes into the wallet too.
    const backAtStripe = await trx.selectFrom("stripe_payments").select(sql<string>`coalesce(sum(amount_minor - overpaid_minor), 0)`.as("n")).where("purpose", "=", "rider_fee").where("ref_id", "=", fee.trip_id).where("status", "in", ["refund_pending", "refunded"]).where("paid_twice", "=", false).executeTakeFirst();
    const byCard = ((await cardPaidOfFees(trx, [fee.trip_id], undefined, ["succeeded"])).get(fee.trip_id) ?? 0) + Number(backAtStripe?.n ?? 0);
    await flagCardPaymentsForRefund(trx, fee.trip_id);
    // Fault 13 (0.18.343, contract.json#finish.refund.carriedFee): a fee a later ride carried (its outstanding_fee line)
    // comes back once. What refunds of that ride already gave back is not given again here.
    const carrierLeft = fee.carried_by ? await carrierRoom(trx, fee.carried_by) : Number.POSITIVE_INFINITY;
    const toWallet = Math.max(0, Math.min(Number(fee.amount_minor) - byCard, carrierLeft));
    if (toWallet > 0) await creditWallet(trx, trip.rider_id, { amountMinor: toWallet, currency: fee.currency }, trip.trip_id, now);
    await trx.updateTable("rider_fees").set({ status: "refunded", settled_at: now, settled_in_wallet: true }).where("trip_id", "=", trip.trip_id).execute();
    // Checker round 1 (M3): live 0.18.7 apps know only paid / owed / waived (statusWords.feeStatus): the wire says waived,
    // refundedAt + refundedToWallet tell the money went back.
    feeStatus = "waived";
    refunded = true;
  }
  // His share is what he was really paid for this no-show: the trip's fee_share entry, never the ride's quoted pay (a
  // no-show without a fee pays him nothing, so nothing is taken back).
  const paid = trip.driver_id
    ? await trx.selectFrom("earnings_entries").select(sql<string>`coalesce(sum(amount_minor), 0)`.as("n")).where("trip_id", "=", trip.trip_id).where("driver_id", "=", trip.driver_id).where("kind", "=", "fee_share").executeTakeFirst()
    : undefined;
  const share = Number(paid?.n ?? 0);
  const taken = takeBack ? share : 0;
  if (taken > 0 && trip.driver_id) {
    await credit(trx, { driverId: trip.driver_id, tripId: trip.trip_id, kind: "adjustment", currency: trip.currency, amount: -taken }, now);
  }
  const earnings = share - taken;
  const reversal = { at: now.toISOString(), by: who.subjectId, reason: body.reason, driverShareTakenBack: taken > 0 };
  const next = { ...cancellation, ...(feeStatus ? { feeStatus } : {}), ...(refunded ? { refundedAt: now.toISOString(), refundedToWallet: !trip.card_state } : {}), reversal };
  const done = await touchTrip(trx, trip, { cancellation: JSON.stringify(next), fare_minor: 0, fare_lines: JSON.stringify([]), driver_earnings_minor: earnings, pickup_pay_minor: 0, driver_bonus_minor: 0, commission_minor: -earnings }, now);
  await audit(trx, { adminId: who.subjectId, action: "trip.reverse_no_show", targetType: "trip", targetId: tripId, zoneId: trip.zone_id, detail: { reason: body.reason, takeBackDriverShare: takeBack, feeStatus: feeStatus ?? null, driverShare: share, driverShareTaken: taken }, at: now });
  await resumTripDay(trx, trip.trip_id, now);
  return done;
}

/** v0.18.8 checker round 1 (M2): POST /admin/trips/{tripId}/pin/unlock { expectedVersion, reason } — audited trip.pin_unlock. */
export async function adminPinUnlock(trx: Trx, who: Principal, tripId: string, body: { expectedVersion: number; reason: string }, now: Date): Promise<TripRow> {
  const trip = await lockForAdmin(trx, who, tripId, body.expectedVersion);
  const done = await adminUnlockPin(trx, trip, now);
  await audit(trx, { adminId: who.subjectId, action: "trip.pin_unlock", targetType: "trip", targetId: tripId, zoneId: trip.zone_id, detail: { reason: body.reason, wrongTotal: Number(trip.pin_wrong_total), blocked: trip.pin_blocked }, at: now });
  return done;
}

export async function adminComplete(trx: Trx, who: Principal, tripId: string, body: { expectedVersion: number; note: string; driverPay?: Money; fare?: unknown }, now: Date): Promise<TripRow> {
  refuseOldFare(body);
  const trip = await lockForAdmin(trx, who, tripId, body.expectedVersion);
  sameCurrency(trip, body.driverPay, "The driver's pay");
  // Supervisor should-fix 5: a pay for a trip with no driver is refused, never silently dropped.
  if (body.driverPay !== undefined && trip.driver_id === null) throw badRequest("This trip has no driver.", "driver_pay_no_driver");
  // The rider pays what the normal completion works out; the admin's driverPay never reaches the fare (S5 J6).
  const done = await completeTrip(trx, { actor: "admin", subjectId: who.subjectId }, tripId, { expectedVersion: body.expectedVersion }, now);
  let final = done;
  let pay: { before: Money; after: Money } | null = null;
  if (body.driverPay !== undefined && done.driver_id !== null) {
    // contract.json#moneyBase.adminFare: the change is from the pay the normal completion works out; an adjustment entry.
    const change = await driverPayChange(trx, done, body.driverPay);
    pay = { before: { amountMinor: payWithoutTip(done), currency: done.currency }, after: body.driverPay };
    if (change !== 0) {
      await credit(trx, { driverId: done.driver_id, tripId, kind: "adjustment", currency: done.currency, amount: change }, now);
      final = await touchTrip(trx, done, { driver_adjustments_minor: Number(done.driver_adjustments_minor ?? 0) + change }, now);
    }
  }
  await audit(trx, { adminId: who.subjectId, action: "trip.complete", targetType: "trip", targetId: tripId, zoneId: trip.zone_id, detail: { note: body.note, from: trip.status, driverPay: body.driverPay ?? null, ...(pay ?? {}) }, at: now });
  return final;
}

/* ---------------------------------------------------------------- adjust (two-person rule) */

export const ADJUST_ACTION = "trip.adjust";
export const REFUND_ACTION = "trip.refund";

// v0.18.82 S5 J6: driverPay is the driver's new pay; fare is only read to refuse it (an approval filed before J6).
type AdjustPayload = { tripId: string; expectedVersion: number; driverPay?: Money; fare?: unknown; waitingSeconds?: number; waiveCancelFee?: boolean; reason: string; before?: Money; after?: Money };

async function adjustTrip(trx: Trx, p: AdjustPayload, now: Date): Promise<Record<string, unknown>> {
  refuseOldFare(p);
  if (p.waiveCancelFee) await lockRiderOfTrip(trx, p.tripId); // v0.18.136 lock order: the rider before the trip
  const trip = await lockTrip(trx, p.tripId);
  expectVersion(trip, p.expectedVersion, "admin");
  sameCurrency(trip, p.driverPay, "The driver's pay");
  const set: Record<string, unknown> = {};
  if (p.waiveCancelFee) {
    // The rider owes nothing more; the driver keeps the share already credited (owner decision 34).
    const fee = await trx.selectFrom("rider_fees").selectAll().where("trip_id", "=", trip.trip_id).forUpdate().executeTakeFirst();
    if (!fee || fee.status !== "owed") throw new ApiError("conflict", "There is no unpaid fee on this trip.", { reason: "no_fee_to_waive", projection: tripProjection(trip, "admin") });
    // S5 J8 (debtModel.adminCorrections): a wallet correction entry, no fee_on_running_trip refusal any more.
    await correctFee(trx, fee, now);
    await trx.updateTable("rider_fees").set({ status: "waived", settled_at: now, settled_in_wallet: true }).where("trip_id", "=", trip.trip_id).execute();
    await closeOpenIntents(trx, "rider_fee", [trip.trip_id]);
    await flagCardPaymentsForRefund(trx, trip.trip_id); // v0.18.136: card money of a waived fee goes back by card
    set["cancellation"] = JSON.stringify({ ...(trip.cancellation as object), feeStatus: "waived" });
    await refreshOutstanding(trx, trip.rider_id, now);
  }
  if (p.waitingSeconds !== undefined || p.driverPay !== undefined) {
    // A paid trip is corrected with a refund, so cash and the record never disagree.
    if (terminal(trip.status)) throw new ApiError("invalid_transition", "This trip is paid; use a refund.", { reason: "use_refund", projection: tripProjection(trip, "admin") });
    // Before accept the offers carry the price; change it once a driver has it.
    if (["draft", "quoted", "requested", "searching", "offered"].includes(trip.status)) throw new ApiError("invalid_transition", "Change the fare or the driver's pay after a driver accepted.", { reason: "adjust_after_accept", projection: tripProjection(trip, "admin") });
    let row = trip;
    if (p.waitingSeconds !== undefined) {
      if (!trip.waiting) throw new ApiError("invalid_transition", "The driver has not arrived yet.", { reason: "no_waiting", projection: tripProjection(trip, "admin") });
      const fare = await fareWithWaiting(trx, trip, p.waitingSeconds);
      const pickupPay = Number(trip.pickup_pay_minor ?? 0);
      // Row L-WAIT-EDIT-DROPS-DISCOUNT: the waiting is priced again, the rider's discount line (booked or fixed at boarding,
      // on the ride part only) stays as it is: the waiting never moves it.
      const lines = [...fare.fareLines, ...((trip.fare_lines as FareLine[] | null) ?? []).filter((l) => l.code === "discount")];
      Object.assign(set, {
        waiting: JSON.stringify({ ...(trip.waiting as object), chargedSeconds: p.waitingSeconds }),
        fare_minor: fare.total.amountMinor,
        fare_lines: JSON.stringify(lines),
        driver_earnings_minor: fare.driverEarnings.amountMinor,
        commission_minor: commissionOf(fare.total.amountMinor, lines, fare.driverEarnings.amountMinor, pickupPay, Number(trip.driver_bonus_minor ?? 0)),
      });
      row = { ...trip, fare_minor: String(fare.total.amountMinor), fare_lines: lines, driver_earnings_minor: String(fare.driverEarnings.amountMinor) };
    }
    // S5 J6 (owner Q-M7, Q-S5-8, S07 M8 "32 DT, keep change"): only the driver's pay moves, as its own change on the trip
    // (driverAdjustments). The fare, its lines and the commission stay; every later re-price sets driver_earnings_minor
    // only, so the change is kept on top. Paid as an adjustment entry when the trip is paid.
    if (p.driverPay !== undefined) {
      const change = await driverPayChange(trx, row, p.driverPay);
      // From the shown (capped) change, so the pay the admin typed is the pay shown.
      if (change !== 0) set["driver_adjustments_minor"] = cappedChangeOf(row) + change;
    }
  }
  if (Object.keys(set).length === 0) throw badRequest("Nothing to change.", "nothing_to_change");
  return tripProjection(await touchTrip(trx, trip, set, now), "admin");
}

registerApprovalHandler(ADJUST_ACTION, async (trx, payload, _approvedBy, _requestedBy, now) => adjustTrip(trx, payload as AdjustPayload, now));

export async function adminAdjust(trx: Trx, who: Principal, tripId: string, body: Omit<AdjustPayload, "tripId"> & { approvalAware?: boolean | undefined; secondFactor?: SecondFactorProof | undefined }, now: Date): Promise<{ status: number; body: unknown }> {
  const { approvalAware, secondFactor, ...given } = body;
  refuseOldFare(given);
  const trip = await adminTrip(trx, who, tripId);
  // The audit line (trip.adjust) carries the driver's pay before and after (contract.json#moneyBase.adminFare).
  const pay = given.driverPay !== undefined ? { before: { amountMinor: payWithoutTip(trip), currency: trip.currency }, after: given.driverPay } : {};
  // v0.18.226 Part B (contract.json#adminApproval.partB): a driver pay change counts against the maximum, |change| both
  // ways, per trip with the other pay changes of this trip (done + waiting + this). Waiting time and a fee waiver: not money here.
  const change = given.driverPay !== undefined ? Math.abs(given.driverPay.amountMinor - payWithoutTip(trip)) : 0;
  const { doneAndWaiting, TRIP_ADJUST_FAMILY } = await import("./moneyApprovals.js");
  const money = change > 0 ? { amountMinor: change, currency: trip.currency, totalMinor: change + (await doneAndWaiting(trx, TRIP_ADJUST_FAMILY, tripId, trip.currency, null, now)), aware: approvalAware === true, secondFactor } : undefined;
  const fields = { ...given, ...(change > 0 ? { gateMinor: change, gateCurrency: trip.currency } : {}) };
  const ran = await runOrRequest<Record<string, unknown>>(trx, who, { action: ADJUST_ACTION, targetType: "trip", targetId: tripId, zoneId: trip.zone_id, payload: { ...fields, ...pay, tripId }, approvePermission: "approval.decide", ...(money ? { money } : {}) }, now);
  return ran.ran ? { status: 200, body: ran.result } : { status: 202, body: ran.pending as PendingApproval };
}

/* ---------------------------------------------------------------- refunds (owner decisions 30, 31) */

// v0.18.226 P1 step 5 (contract.json#finish.refund.reasons, owner Q8): who carries the money is the admin's pick.
export const REFUND_REASON_CODES = ["driver_fault", "movera_fault", "goodwill"] as const;
export type RefundReasonCode = (typeof REFUND_REASON_CODES)[number];
type RefundPayload = { tripId: string; expectedVersion: number; amount: Money; reason: string; fromDriver?: boolean; reasonCode?: RefundReasonCode; reasonSource?: "picked" | "derived_from_fromDriver" | "not_given" };
/** Only driver_fault takes the driver's share; an older payload without reasonCode keeps its fromDriver (step 5, R1). */
const takesFromDriver = (p: RefundPayload): boolean => (p.reasonCode ? p.reasonCode === "driver_fault" : p.fromDriver === true);

export function refundView(r: { refund_id: string; trip_id: string; currency: string; amount_minor: string; reason: string; status: string; approval_id: string | null; created_at: Date; destination: string | null; payout_status: string | null; from_driver: boolean; paid_at: Date | null; reason_code?: string | null; driver_share_minor?: string | number }) {
  return {
    refundId: r.refund_id,
    paymentId: `pay_${r.trip_id}`,
    tripId: r.trip_id,
    amount: { amountMinor: Number(r.amount_minor), currency: r.currency },
    reason: r.reason,
    status: r.status,
    ...(r.approval_id ? { approvalId: r.approval_id } : {}),
    createdAt: r.created_at.toISOString(),
    // Where the money goes (owner decision 30): null until the rider chooses.
    destination: r.destination,
    payoutStatus: r.payout_status,
    ...(r.paid_at ? { paidAt: r.paid_at.toISOString() } : {}),
    fromDriver: r.from_driver,
    // v0.18.226 finish.refund.reasons: absent on older refunds; the share taken from the driver (0 when none).
    ...(r.reason_code ? { reasonCode: r.reason_code } : {}),
    driverShare: { amountMinor: Number(r.driver_share_minor ?? 0), currency: r.currency },
  };
}

export { paidByRider };

/** The old fees a ride carried (rider_fees.carried_by) that were given back since (status refunded). */
async function carriedFeesBack(ex: Executor, tripId: string): Promise<number> {
  const row = await ex.selectFrom("rider_fees").select(sql<string>`coalesce(sum(amount_minor), 0)`.as("n")).where("carried_by", "=", tripId).where("status", "=", "refunded").executeTakeFirstOrThrow();
  return Number(row.n);
}

/** What a ride that carried an old fee can still give back: what the rider paid, less refunds, lost disputes and fees given back. */
async function carrierRoom(ex: Executor, carrierId: string): Promise<number> {
  const carrier = (await ex.selectFrom("trips").selectAll().where("trip_id", "=", carrierId).executeTakeFirst()) as TripRow | undefined;
  if (!carrier) return 0;
  const done = await ex.selectFrom("refunds").select(sql<string>`coalesce(sum(amount_minor), 0)`.as("n")).where("trip_id", "=", carrierId).where("status", "=", "done").executeTakeFirstOrThrow();
  const lost = await ex.selectFrom("card_disputes").select(sql<string>`coalesce(sum(amount_minor), 0)`.as("n")).where("trip_id", "=", carrierId).where("status", "=", "lost").executeTakeFirstOrThrow();
  return Math.max(0, paidByRider(carrier) - Number(done.n) - Number(lost.n) - (await carriedFeesBack(ex, carrierId)));
}

/** What can still be refunded: what the rider paid (paidByRider), less the refunds already made. */
async function refundRoom(ex: Executor, trip: TripRow, amount: Money, now: Date) {
  sameCurrency(trip, amount, "The refund");
  if (!terminal(trip.status) || !["captured", "partially_refunded"].includes(trip.payment_status ?? "")) {
    throw new ApiError("invalid_transition", "Only a paid trip can be refunded.", { reason: "not_paid", projection: tripProjection(trip, "admin") });
  }
  if (amount.amountMinor <= 0) throw badRequest("The refund must be more than 0.", "invalid_amount");
  // v0.18.226 P1 step 5 (contract.json#finish.refund.reasons.disputes): an open FORMAL dispute = refused; an open inquiry
  // (warning_*) is not (refunding settles it; noted in the audit); a lost one's money is already back with the rider, so it
  // is off the room; won and warning_closed change nothing.
  const disputes = await ex.selectFrom("card_disputes").select(["status", "closed_at", "amount_minor"]).where("trip_id", "=", trip.trip_id).execute();
  const inquiryOpen = disputes.some((d) => d.closed_at === null && d.status.startsWith("warning_") && d.status !== "warning_closed");
  if (disputes.some((d) => d.closed_at === null && (d.status === "needs_response" || d.status === "under_review"))) throw new ApiError("conflict", "The bank is handling a dispute for this ride. Refund after it is decided.", { reason: "trip_disputed", projection: tripProjection(trip, "admin") });
  const lost = disputes.filter((d) => d.status === "lost").reduce((sum, d) => sum + Number(d.amount_minor), 0);
  const done = await ex.selectFrom("refunds").select((eb) => eb.fn.coalesce(eb.fn.sum<string>("amount_minor"), sql<string>`0`).as("n")).where("trip_id", "=", trip.trip_id).where("status", "=", "done").executeTakeFirstOrThrow();
  // Only money that really came in can go out: the card part of a ride that is never charged is not in the room.
  const neverPaid = isCardMethod(trip.payment_method) && cardNeverPaid(trip, now, await noHoldFrom(ex)) ? cardPays(trip) : 0;
  // Nor a card part that was written off (under Stripe's smallest charge, or an erased rider's debt).
  const writtenOff = Number((await ex.selectFrom("rider_card_debts").select((eb) => eb.fn.coalesce(eb.fn.sum<string>("amount_minor"), sql<string>`0`).as("n")).where("trip_id", "=", trip.trip_id).where("status", "=", "written_off").executeTakeFirstOrThrow()).n);
  // Fault 13 (0.18.343, contract.json#finish.refund.carriedFee): an old fee this ride carried that was given back by its
  // no-show's reversal is not in the room any more.
  const feesBack = await carriedFeesBack(ex, trip.trip_id);
  const paid = paidByRider(trip) - neverPaid - writtenOff;
  const left = paid - Number(done.n) - lost - feesBack;
  if (amount.amountMinor > left) throw badRequest(`At most ${moneyText({ amountMinor: Math.max(0, left), currency: trip.currency as CurrencyCode })} is left to refund.${neverPaid > 0 ? " The card was never charged for this ride." : writtenOff > 0 ? " A card part was never paid and is written off." : ""}`, "refund_too_large");
  return { paid, left, inquiryOpen };
}

async function createRefund(trx: Trx, p: RefundPayload, createdBy: string, now: Date, approvedLater: boolean): Promise<Record<string, unknown>> {
  await lockRiderOfTrip(trx, p.tripId); // v0.18.136 lock order: the rider before the trip (a credit part moves her balance)
  const trip = await lockTrip(trx, p.tripId);
  // Deep fix 2026-11-02 (g7-g9 M4): an approved refund reads the trip as it is at approval (a note or pay change since
  // the request moved the version); the money rules (refundRoom) are checked again on that row.
  if (!approvedLater) expectVersion(trip, p.expectedVersion, "admin");
  const { paid, left } = await refundRoom(trx, trip, p.amount, now);
  // Fable security C1 (contract.json#cardPayments.refundDestinationCard): the card part is settled FIRST, in this
  // transaction, and its row is written with destination card (no rider choice), so the same money can never also go to
  // the wallet / Swish / bank. The credit part (payments/creditPart.ts) is a row with destination wallet, put on her credit
  // here and now. Only the rest (paid in the car) is a row with destination null that the rider chooses for.
  const cardRow = newId("rfd", now.getTime()); // plan job 13: its Stripe refunds name it
  const cardPart = await cardPartOfRefund(trx, trip, p.amount.amountMinor, now, cardRow);
  const creditPart = await creditPartOf(trx, trip, p.amount.amountMinor - cardPart);
  const chosenPart = p.amount.amountMinor - cardPart - creditPart;
  const rows: Array<{ id: string; amount: number; destination: "card" | "wallet" | null }> = [];
  if (cardPart > 0) rows.push({ id: cardRow, amount: cardPart, destination: "card" });
  if (chosenPart > 0) rows.push({ id: newId("rfd", now.getTime()), amount: chosenPart, destination: null });
  if (creditPart > 0) rows.push({ id: newId("rfd", now.getTime()), amount: creditPart, destination: "wallet" });
  for (const r of rows) {
    await trx.insertInto("refunds").values({ refund_id: r.id, trip_id: trip.trip_id, rider_id: trip.rider_id, currency: trip.currency, amount_minor: r.amount, reason: p.reason, status: "done", approval_id: null, from_driver: takesFromDriver(p), reason_code: p.reasonCode ?? null, destination: r.destination, payout_to: null, payout_status: null, created_by: createdBy, created_at: now, card_tracked: r.destination === "card" }).execute();
  }
  if (creditPart > 0) await creditWallet(trx, trip.rider_id, { amountMinor: creditPart, currency: trip.currency }, trip.trip_id, now);
  // The admin's answer (and the driver notice) name the card row when there is one.
  const refundId = rows[0]!.id;
  // "Take from driver": the driver loses their share of the refunded money (owner decision 31).
  if (takesFromDriver(p) && trip.driver_id && paid > 0) {
    // v0.18.242 (finance/driverCarried.ts): his share x all he carries / what she paid for the ride, one
    // adjustment. Movera's credit entry stays, whoever carries the refund.
    const share = await driverCarriedShare(trx, trip);
    if (share > 0) {
      const entryId = await credit(trx, { driverId: trip.driver_id, tripId: trip.trip_id, kind: "adjustment", currency: trip.currency, amount: -share }, now);
      await trx.updateTable("refunds").set({ driver_share_minor: share, driver_entry_id: entryId ?? null }).where("refund_id", "=", refundId).execute(); // v0.18.226 step 5
      // v0.18.10 (contract.json#finish.driverMoney): the driver's one number on the trip moves with it.
      await trx.updateTable("trips").set({ driver_adjustments_minor: sql`driver_adjustments_minor - ${share}`, driver_refund_taken_minor: sql`driver_refund_taken_minor + ${share}` }).where("trip_id", "=", trip.trip_id).execute();
      // v0.18.91 job A7 (contract.json#finish.refund.driverNotice): the driver is told how much and why (bell + push).
      await noticeDriverRefund(trx, { trip_id: trip.trip_id, zone_id: trip.zone_id, driver_id: trip.driver_id }, { amountMinor: share, currency: trip.currency as CurrencyCode }, refundId, p.reason, now);
    }
  }
  await trx.updateTable("trips").set({ refunded_minor: sql`refunded_minor + ${p.amount.amountMinor}` }).where("trip_id", "=", trip.trip_id).execute();
  const all = p.amount.amountMinor === left;
  // v0.10.3: refunds count on the trip's day; an earlier day's summary is re-summed now.
  await resumTripDay(trx, trip.trip_id, now);
  // Release 1 fix 1 (contract.json#sellerDetails.invoice.creditNotes): an invoiced trip gets this refund's credit note now.
  await syncCreditNotes(trx, trip.trip_id, now);
  // touchTrip re-reads the row, so the projection event carries the new refunded / adjustments numbers.
  await touchTrip(trx, trip, { payment_status: all ? "refunded" : "partially_refunded" }, now);
  const row = await trx.selectFrom("refunds").selectAll().where("refund_id", "=", refundId).executeTakeFirstOrThrow();
  // Deep fix 2026-11-02 (g7-g9 P2-M5): the rider hears about it (bell + push, his language).
  await noticeRefund(trx, trip, p.amount, now);
  const cardRefund = (await cardRefundStates(trx, [row])).get(refundId);
  return { ...refundView(row), ...(cardRefund ? { cardRefund } : {}) };
}

/**
 * The card part of a refund (Fable security C1). v0.18.223 (contract.json#cardPayments.refunds) + Fable 2 M1 / M10: on a
 * card trip the card part is QUEUED here, in the refund's transaction (sent by the card job with no transaction open;
 * Stripe off = it waits, never "sent"): the trip's open card debt is lowered first, then the rest is spread over what the
 * card paid, never more than it took less the refunds before. A card still held is not refunded at Stripe: the end of the
 * ride captures less (settleTrip reads refunded_minor), so the card part is what the card still has to pay. A pay-in-car
 * or wallet ride has no card part (0).
 */
async function cardPartOfRefund(trx: Trx, trip: TripRow, amountMinor: number, now: Date, refundId: string): Promise<number> {
  // Payment audit 6: a ride with nothing held whose card part the card job has not taken yet: as a held one.
  const toCome = settlesWithoutHold(trip, now, await noHoldFrom(trx));
  if (!toCome && (!trip.card_state || trip.card_state === "released")) return 0;
  if (toCome || trip.card_state === "held") return Math.min(amountMinor, Math.max(0, cardPays(trip) - Number(trip.refunded_minor ?? 0)));
  const { debtCut, queued } = await queueTripRefund(trx, trip, amountMinor, now, refundId);
  return debtCut + queued;
}

const REFUND_TEXT = { sv: { title: "Återbetalning", body: "Du får tillbaka {amount} för din resa." }, fr: { title: "Remboursement", body: "Vous êtes remboursé de {amount} pour votre course." }, en: { title: "Refund", body: "You get {amount} back for your trip." } } as const;
/** Price format (owner 2026-11-14; audit price-display gap 14): the refund in the shared money text ("12.350 DT", not "12,350 TND"). */
export const refundNoticeBody = (amount: Money, lang: keyof typeof REFUND_TEXT): string => REFUND_TEXT[lang].body.replace("{amount}", moneyText(amount));
async function noticeRefund(trx: Trx, trip: TripRow, amount: Money, now: Date) {
  // v0.18.66 §87: the one notice-language rule (his language, else the trip country's, TN fr, else en).
  const lang = await noticeLanguage(trx, { actor: "rider", id: trip.rider_id }, trip.zone_id);
  const { texts, ...text } = noticeTexts(lang, (l) => ({ title: REFUND_TEXT[l].title, body: refundNoticeBody(amount, l) }));
  await notify(trx, { audience: "rider", subjectId: trip.rider_id, kind: "refund", ...text, deepLink: `movera://trips/${trip.trip_id}/receipt`, tripId: trip.trip_id, data: { tripId: trip.trip_id, amount, texts } }, now);
}

// Run at once (approvedBy null) or self-approved (the admin himself): the version is compared again under the lock, as
// laterApproval in moneyApprovals.ts. Only a request a SECOND admin approves later reads the trip as it is then.
registerApprovalHandler(REFUND_ACTION, async (trx, payload, approvedBy, requestedBy, now) => createRefund(trx, payload as RefundPayload, requestedBy, now, approvedBy !== null && approvedBy !== requestedBy));

/**
 * v0.18.226 (contract.json#adminApproval, Fable A1): the money of a trip's refunds that counts against the maximum —
 * the refunds already made, the requests still waiting for a second admin, and this one (splitting never beats it).
 */
export async function tripRefundTotal(trx: Trx, tripId: string, currency: string, now: Date, extraMinor: number): Promise<number> {
  const done = await trx.selectFrom("refunds").select((eb) => eb.fn.coalesce(eb.fn.sum<string>("amount_minor"), eb.val("0")).as("n")).where("trip_id", "=", tripId).where("currency", "=", currency).executeTakeFirstOrThrow();
  const waiting = await trx.selectFrom("approvals").select((eb) => eb.fn.coalesce(eb.fn.sum<string>("amount_minor"), eb.val("0")).as("n")).where("action", "=", REFUND_ACTION).where("target_id", "=", tripId).where("currency", "=", currency).where("status", "=", "pending_approval").where("expires_at", ">", now).executeTakeFirstOrThrow();
  return Number(done.n) + Number(waiting.n) + extraMinor;
}

export async function adminRefund(trx: Trx, who: Principal, tripId: string, body: Omit<RefundPayload, "tripId" | "reasonSource"> & { secondFactor?: SecondFactorProof | undefined; approvalAware?: boolean | undefined }, now: Date): Promise<{ status: number; body: unknown }> {
  const { secondFactor, approvalAware, ...given } = body;
  const rest = refundReasonOf(given);
  const trip = await adminTrip(trx, who, tripId);
  // Checked now too, so a request that cannot work is refused at once instead of waiting for a second admin.
  expectVersion(trip, rest.expectedVersion, "admin");
  const { inquiryOpen } = await refundRoom(trx, trip, rest.amount, now);
  if (inquiryOpen) Object.assign(rest, { inquiryOpen: true }); // F1: in the payload, so the audit detail carries it
  const money = { amountMinor: rest.amount.amountMinor, currency: rest.amount.currency, totalMinor: await tripRefundTotal(trx, tripId, rest.amount.currency, now, rest.amount.amountMinor), aware: approvalAware === true, secondFactor };
  const ran = await runOrRequest<Record<string, unknown>>(trx, who, { action: REFUND_ACTION, targetType: "refund", targetId: tripId, zoneId: trip.zone_id, payload: { ...rest, tripId }, approvePermission: "approval.decide", money }, now);
  return ran.ran ? { status: 201, body: ran.result } : { status: 202, body: ran.pending };
}

/**
 * v0.18.226 P1 step 5 (contract.json#finish.refund.reasons): fromDriver follows reasonCode (not matching = 400
 * reason_conflict). An older panel without reasonCode still works (R1): fromDriver true IS driver_fault; otherwise no code.
 * The pick and where it came from go into the payload, so the approver cannot change it and the audit shows it.
 */
function refundReasonOf<T extends { reasonCode?: RefundReasonCode | undefined; fromDriver?: boolean | undefined }>(body: T): T & Pick<RefundPayload, "reasonSource"> {
  if (body.reasonCode) {
    if (body.fromDriver !== undefined && body.fromDriver !== (body.reasonCode === "driver_fault")) throw badRequest("The reason and \"take from the driver\" do not match.", "reason_conflict");
    return { ...body, fromDriver: body.reasonCode === "driver_fault", reasonSource: "picked" };
  }
  return body.fromDriver === true ? { ...body, reasonCode: "driver_fault", reasonSource: "derived_from_fromDriver" } : { ...body, reasonSource: "not_given" };
}

/** v0.18.226 adminApproval: a refund paid by hand (Swish / bank) above the maximum waits for a second admin too. */
export const REFUND_PAID_ACTION = "refund.paid";
async function setRefundPaid(trx: Trx, refundId: string, paidBy: string, now: Date) {
  const r = await trx.selectFrom("refunds").selectAll().where("refund_id", "=", refundId).forUpdate().executeTakeFirst();
  if (!r) throw new ApiError("not_found", "No such refund.", { reason: "refund_not_found" });
  if (r.payout_status !== "pending") throw new ApiError("conflict", r.payout_status === "paid" ? "This refund is already paid." : "The rider has not chosen Swish or a bank account.", { reason: r.payout_status === "paid" ? "already_paid" : "no_payout" });
  await refuseIfPaidTwice(trx, refundId);
  await trx.updateTable("refunds").set({ payout_status: "paid", paid_at: now, paid_by: paidBy }).where("refund_id", "=", refundId).execute();
  return refundView((await trx.selectFrom("refunds").selectAll().where("refund_id", "=", refundId).executeTakeFirstOrThrow()));
}
registerApprovalHandler(REFUND_PAID_ACTION, async (trx, payload, _approvedBy, requestedBy, now) => setRefundPaid(trx, String(payload["refundId"]), requestedBy, now));

/** POST /admin/refunds/{refundId}/paid: the admin sent the Swish or bank payment by hand. */
export async function markRefundPaid(trx: Trx, who: Principal, refundId: string, body: { note?: string; secondFactor?: SecondFactorProof | undefined; approvalAware?: boolean | undefined }, now: Date): Promise<{ status: number; body: unknown }> {
  const r = await trx.selectFrom("refunds").selectAll().where("refund_id", "=", refundId).forUpdate().executeTakeFirst();
  if (!r) throw new ApiError("not_found", "No such refund.", { reason: "refund_not_found" });
  const trip = await adminTrip(trx, who, r.trip_id);
  if (r.payout_status !== "pending") throw new ApiError("conflict", r.payout_status === "paid" ? "This refund is already paid." : "The rider has not chosen Swish or a bank account.", { reason: r.payout_status === "paid" ? "already_paid" : "no_payout" });
  // Fable A1: the trip's total refunds (this one is already in them).
  const money = { amountMinor: Number(r.amount_minor), currency: r.currency, totalMinor: await tripRefundTotal(trx, r.trip_id, r.currency, now, 0), aware: body.approvalAware === true, secondFactor: body.secondFactor };
  const ran = await runOrRequest<Record<string, unknown>>(trx, who, { action: REFUND_PAID_ACTION, targetType: "refund", targetId: refundId, zoneId: trip.zone_id, payload: { refundId, note: body.note ?? null, destination: r.destination }, approvePermission: "approval.decide", money }, now);
  return ran.ran ? { status: 200, body: ran.result } : { status: 202, body: ran.pending };
}

/**
 * v0.18.254 (cardRefundFailedAdmin.givenBack): a counted action like refund.paid (adminApproval). Counted ONCE as money out
 * (leading Q42): the trip's refunds total already holds the refund row this money belongs to, so it is not added again;
 * an old failure with no refund row adds its amount once.
 */
registerApprovalHandler(REFUND_GIVEN_BACK_ACTION, async (trx, payload, _approvedBy, requestedBy, now) => setGivenBack(trx, String(payload["failureId"]), String(payload["note"] ?? ""), requestedBy, now));
export async function markGivenBack(trx: Trx, who: Principal, failure: { failureId: string; tripId: string; zoneId: string; amountMinor: number; currency: string; hasRow: boolean }, body: { note: string; secondFactor?: SecondFactorProof | undefined; approvalAware?: boolean | undefined }, now: Date): Promise<{ status: number; body: unknown }> {
  const totalMinor = await tripRefundTotal(trx, failure.tripId, failure.currency, now, failure.hasRow ? 0 : failure.amountMinor);
  const money = { amountMinor: failure.amountMinor, currency: failure.currency, totalMinor, aware: body.approvalAware === true, secondFactor: body.secondFactor };
  const ran = await runOrRequest<Record<string, unknown>>(trx, who, { action: REFUND_GIVEN_BACK_ACTION, targetType: "trip", targetId: failure.tripId, zoneId: failure.zoneId, payload: { failureId: failure.failureId, note: body.note, amountMinor: failure.amountMinor, currency: failure.currency }, approvePermission: "approval.decide", money }, now);
  return ran.ran ? { status: 200, body: ran.result } : { status: 202, body: ran.pending };
}

/* ---------------------------------------------------------------- reads */

export async function tripOffers(ex: Executor, trip: TripRow, input: { cursor?: string; limit: number }) {
  let q = ex.selectFrom("offers").selectAll().where("trip_id", "=", trip.trip_id);
  if (input.cursor) q = q.where("offer_id", "<", input.cursor);
  const rows = await q.orderBy("offer_id", "desc").limit(input.limit + 1).execute();
  const page = rows.slice(0, input.limit);
  return { items: page.map((o) => ({ ...offerView(o, trip, "admin"), driverId: o.driver_id })), nextCursor: rows.length > input.limit ? page[page.length - 1]!.offer_id : null };
}

/** Drivers near the pickup for an assign or a radar group (contract §3.1): radius (5 / 7 / 10 km presets), the zone, or the zone and around it. */
export async function nearbyDrivers(ex: Executor, trip: TripRow, input: { scope: "radius" | "zone" | "zone_and_neighbours"; radiusKm?: number }, now: Date) {
  const radiusKm = input.scope === "radius" ? input.radiusKm ?? 5 : input.scope === "zone_and_neighbours" ? 25 : Infinity;
  // S4 B1.20 (owner yes, W1 Q81b): not every online driver of every country, only the drivers whose fresh position is
  // in the trip's zone or within the radius (nearArea.ts). The filter below stays and decides, so the lists are the same.
  const near = await driversNear(ex, input.scope === "zone" ? { zoneId: trip.zone_id } : { box: boxAround(trip.pickup as Place, radiusKm) }, now);
  if (near === null) return { items: [], scope: input.scope, ...(input.scope === "radius" ? { radiusKm } : {}) };
  // Owner 26 Dec (answers.md:15, :17): the place an offer is made from: the good one when it counts, else the newest rough one.
  const from = offerPlace(now);
  const rows = await near
    .select(["drivers.driver_id", "drivers.first_name", "drivers.online_status", "drivers.category_ids", from.lat.as("lat"), from.lng.as("lng"), "driver_locations.accuracy", "driver_locations.good_accuracy", sql<boolean>`${positionCounts(now)}`.as("good_counts"), "driver_locations.heading", "driver_locations.speed_mps", "driver_locations.moving", from.measuredAt.as("measured_at"), from.zoneId.as("zone_id")])
    .where("drivers.account_status", "=", "active")
    .where("drivers.online_status", "in", ["online", "on_trip"])
    .where("driver_locations.received_at", ">", new Date(now.getTime() - STALE_AFTER_SECONDS * 1000))
    .where(offerCounts(now))
    .execute();
  const open = await ex.selectFrom("offers").select(["driver_id", "offer_id"]).where("trip_id", "=", trip.trip_id).where("status", "=", "open").execute();
  const items = rows
    .map((d) => ({ d, km: dispatchKm(d, trip.pickup as Place) }))
    .filter(({ d, km }) => (input.scope === "zone" ? d.zone_id === trip.zone_id : km <= radiusKm))
    .sort((a, b) => a.km - b.km || (a.d.driver_id < b.d.driver_id ? -1 : 1))
    .slice(0, 100)
    .map(({ d, km }) => ({
      driverId: d.driver_id,
      firstName: d.first_name,
      onlineStatus: d.online_status,
      moving: d.moving,
      // LOC-5 (Fable A3): the shown place is the last good one, so the width is that place's own; a rough place shows its own width.
      location: { lat: d.lat, lng: d.lng, accuracy: d.good_counts ? d.good_accuracy ?? d.accuracy : d.accuracy, ...(d.heading !== null ? { heading: d.heading } : {}), ...(d.speed_mps !== null ? { speedMps: d.speed_mps } : {}), moving: d.moving, measuredAt: d.measured_at.toISOString() },
      distanceMeters: Math.round(km * 1000),
      pickupEtaSeconds: Math.max(60, Math.round((km / 24) * 3600)),
      ...(d.zone_id ? { zoneId: d.zone_id } : {}),
      categoryIds: d.category_ids,
      ...(open.find((o) => o.driver_id === d.driver_id) ? { openOfferId: open.find((o) => o.driver_id === d.driver_id)!.offer_id } : {}),
    }));
  return { items, scope: input.scope, ...(input.scope === "radius" ? { radiusKm } : {}) };
}

/** v0.18.136 lock order (money review of 0203ebb8): the trip's rider row before the trip row, as the Stripe webhook. */
async function lockRiderOfTrip(trx: Trx, tripId: string): Promise<void> {
  const row = await trx.selectFrom("trips").select("rider_id").where("trip_id", "=", tripId).executeTakeFirst();
  if (row?.rider_id) await lockRiderRow(trx, row.rider_id);
}

/**
 * v0.18.136: a fee that stops being owed by a waive or a reversed no-show gives its card money back by card: each
 * succeeded card payment of it is flagged paidTwice with overpaid = its whole amount (the admin's Refund).
 */
async function flagCardPaymentsForRefund(trx: Trx, tripId: string): Promise<void> {
  await trx.updateTable("stripe_payments").set({ paid_twice: true, overpaid_minor: sql<number>`amount_minor` }).where("purpose", "=", "rider_fee").where("ref_id", "=", tripId).where("status", "=", "succeeded").execute();
}
