import { sql } from "kysely";
import { liveDocument } from "../config/service.js";
import { contract } from "../contract/contract.js";
import type { Executor, Trx } from "../db/db.js";
import { appendTripEvent, type TripRow } from "../db/tripLog.js";
import { ApiError } from "../http/errors.js";
import { newId } from "../ids.js";
import { cancelTimer, scheduleTimer, type TimerHandler } from "../jobs/timers.js";
import { lockTripNow } from "../dispatch/runtime.js";
import { noticeLanguage } from "../notifications/noticeLanguage.js";
import { notify } from "../notifications/service.js";
import { RIDER_TRIP_PUSH } from "../notifications/tripPush.js";
import { recordExtraHold, type PreparedExtra } from "../payments/extraHold.js";
import { commissionOf } from "../rules/commission.js";
import { priceFare, type FareLine } from "../rules/fare.js";
import { longRideDue, longRideFinalPrice, longRideMaxPrice, type LongRideAnswer, type LongRideSettings } from "../rules/longRide.js";
import { extrasOf } from "../rules/priceExtras.js";
import { lockOwnTrip } from "./commands.js";
import { longRideOf, type LongRideState } from "./longRideState.js";
import { tripProjection } from "./projection.js";
import { onBoardKm, pricingOf } from "./ride/settings.js";
import { ONBOARD } from "./ride/shared.js";
import { stopWaitedSeconds, visitsOf } from "./ride/stopClock.js";

/**
 * v0.18.236 (contract.json#longRide, plan job 21; owner 2026-12-22 "We have a time. And distance."): a ride that gets MORE
 * than 35 minutes or 10 km longer than its plan, whatever the reason. OFF by default (DriverAppConfig.longRide.mode).
 *   measure = the one count on the trip (GET /admin/long-rides), nothing for the rider or the driver;
 *   on      = the rider is asked once: accept a price up to X, continue at the agreed price, or end the ride.
 * Checked in each ETA tick with the rider on board (trips/eta.ts), in a savepoint: it can never stop the ETA. Everything
 * is on the trip row (trips.long_ride) and in database timers, so a restart loses nothing and never asks twice.
 */
type Lang = "sv" | "fr" | "en";
type Range = [number, number];
const LR = (contract as unknown as { longRide: { settings: { ranges: Record<string, Range>; nullable: string[] }; texts: Record<"title" | "titleKm" | "pushBody", Record<Lang, string>> } }).longRide;
const DEFAULTS = (contract as unknown as { configDefaults: { longRide: Settings } }).configDefaults.longRide;
export const LONG_RIDE_REMIND = "long_ride_remind";

export type Settings = Omit<Required<LongRideSettings>, "on" | "maxAsks"> & { mode: "off" | "measure" | "on"; reminderMinutes: number; neverCategories?: string[] };

/** settings.save: a field left out = its default; any wrong value = off; a stored maxRaisePercent above 50 counts as 50. */
export function longRideSettingsOf(doc: unknown): Settings {
  const own = (doc as { longRide?: unknown } | null | undefined)?.longRide;
  if (own === undefined || own === null) return { ...DEFAULTS };
  if (typeof own !== "object" || Array.isArray(own)) return { ...DEFAULTS, mode: "off" };
  const out = { ...DEFAULTS, ...(own as object) } as Settings & Record<string, unknown>;
  const top = LR.settings.ranges["maxRaisePercent"]![1];
  if (typeof out.maxRaisePercent === "number" && out.maxRaisePercent > top) out.maxRaisePercent = top;
  const good = (["off", "measure", "on"] as unknown[]).includes(out.mode) && Object.entries(LR.settings.ranges).every(([k, [lo, hi]]) => {
    const v = out[k];
    return v === null ? LR.settings.nullable.includes(k) : typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
  });
  const list = out.neverCategories === undefined || (Array.isArray(out.neverCategories) && out.neverCategories.every((c) => typeof c === "string"));
  return good && list ? out : { ...out, mode: "off" };
}

/** GET /driver/config without the setting: the server's own (contract.json#longRide.settings.where). */
export function withoutLongRide(document: Record<string, unknown>): Record<string, unknown> {
  const { longRide: _l, ...rest } = document;
  void _l;
  return rest;
}

/** So far on board: the time less every minute at a middle stop (the rider's own, with its own price), and the traced km. */
async function soFar(ex: Executor, trip: TripRow, now: Date): Promise<{ seconds: number; waited: number; km: number | null }> {
  const since = trip.boarded_at ?? now;
  const waited = visitsOf(trip).reduce((sum, v) => sum + stopWaitedSeconds(v, now), 0);
  return { seconds: Math.max(0, (now.getTime() - since.getTime()) / 1000), waited, km: await onBoardKm(ex, trip, since) };
}

/** The ride's own price of a way, without waiting (as a route change prices it): its document, car type, surge and extras. */
async function pricer(ex: Executor, trip: TripRow) {
  const doc = await pricingOf(ex, trip);
  const stops = ((trip.stops as unknown[]) ?? []).map(() => 0);
  return (km: number, minutes: number) =>
    priceFare(doc, { categoryId: trip.category_id, km, minutes, kind: trip.kind, surgeMultiplier: Number(trip.surge_multiplier), stopWaitSeconds: stops, ...extrasOf(trip.price_extras as Record<string, unknown>) });
}

type Plan = { seconds: number; meters: number | null };
/**
 * What "longer" is measured from: the plan of the price she has now. That plan runs from the pickup, so after a route
 * change with the rider on board (trips.long_ride_plan) it is the ride as it stood at the first map answer after the
 * change: what was driven before it, a way back included, is never counted. null = not known yet.
 */
function planOf(trip: TripRow): Plan | null {
  const from = trip.long_ride_plan as Partial<Plan> | null;
  if (from === null || from === undefined) return { seconds: trip.duration_seconds ?? 0, meters: trip.distance_meters ?? 0 };
  return typeof from.seconds === "number" ? { seconds: from.seconds, meters: from.meters ?? null } : null;
}

/** What the longer way costs more than the plan of the price she has now (raises and paid waiting stay in the agreed price). */
async function priceMore(ex: Executor, trip: TripRow, plan: Plan, km: number | null, seconds: number): Promise<{ total: number; driver: number }> {
  const price = await pricer(ex, trip);
  const planKm = (trip.distance_meters ?? 0) / 1000;
  const planSeconds = trip.duration_seconds ?? 0;
  const moreKm = km === null || plan.meters === null ? 0 : km - plan.meters / 1000;
  const planned = price(planKm, planSeconds / 60);
  const longer = price(Math.max(0, planKm + moreKm), Math.max(0, planSeconds + seconds - plan.seconds) / 60);
  return { total: longer.total.amountMinor - planned.total.amountMinor, driver: longer.driverEarnings.amountMinor - planned.driverEarnings.amountMinor };
}

/** The plan came from a real road answer, not a straight-line estimate (rule.known). */
async function planKnown(ex: Executor, trip: TripRow): Promise<boolean> {
  if (trip.route_polyline || trip.long_ride_plan) return true; // long_ride_plan: made from a map answer
  const change = trip.route_change as { status?: string; routeQuoteId?: string } | null;
  if (change?.status !== "accepted" || !change.routeQuoteId) return false;
  const quote = await ex.selectFrom("route_quotes").select("route_source").where("route_quote_id", "=", change.routeQuoteId).executeTakeFirst();
  return quote?.route_source === "google";
}

/**
 * rule.never: the zone's own list (longRide.neverCategories), and in France a taxi category and an airport flat fare. There
 * is no taxi mark on a category, so its id or name counts too, beside the list.
 */
async function neverHere(ex: Executor, trip: TripRow, never: readonly string[] | undefined): Promise<boolean> {
  if (never?.includes(trip.category_id)) return true;
  const zone = await ex.selectFrom("zones").select("country").where("zone_id", "=", trip.zone_id).executeTakeFirst();
  if (zone?.country !== "FR") return false;
  if (extrasOf(trip.price_extras as Record<string, unknown>).fixedRouteId) return true;
  const category = await ex.selectFrom("categories").select("label").where("category_id", "=", trip.category_id).executeTakeFirst();
  return /taxi/i.test(`${trip.category_id} ${category?.label ?? ""}`);
}

export type RouteLeft = { distanceMeters: number; durationSeconds: number; source: string; offRoute: boolean };

/** One ETA tick with the rider on board: is this ride much longer now? `left` = what the tick measured on the live route. */
export async function longRideTick(trx: Trx, tripId: string, left: RouteLeft, now: Date): Promise<void> {
  const zone = await trx.selectFrom("trips").select("zone_id").where("trip_id", "=", tripId).executeTakeFirst();
  if (!zone) return;
  const settings = longRideSettingsOf((await liveDocument(trx, "driver_app_config", zone.zone_id))?.document);
  if (settings.mode === "off") return;
  await sql`SAVEPOINT long_ride`.execute(trx);
  try {
    await check(trx, tripId, settings, left, now);
    await sql`RELEASE SAVEPOINT long_ride`.execute(trx);
  } catch (error) {
    await sql`ROLLBACK TO SAVEPOINT long_ride`.execute(trx);
    await sql`RELEASE SAVEPOINT long_ride`.execute(trx);
    console.warn(JSON.stringify({ msg: "long ride check failed", tripId, error: (error as { code?: string }).code ?? (error as Error).name }));
  }
}

async function check(trx: Trx, tripId: string, settings: Settings, left: RouteLeft, now: Date): Promise<void> {
  const trip = await trx.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  if (!ONBOARD.includes(trip.status) || trip.boarded_at === null) return;
  // Only told to the admin: it blocks nothing and triggers nothing.
  if (left.offRoute && trip.left_route_at === null) await trx.updateTable("trips").set({ left_route_at: now }).where("trip_id", "=", tripId).execute();
  if (planOf(trip) === null && !left.offRoute && left.source === "google") {
    const here = await soFar(trx, trip, now);
    const start: Plan = { seconds: Math.round(Math.max(0, here.seconds - here.waited) + left.durationSeconds), meters: here.km === null ? null : Math.round(here.km * 1000 + left.distanceMeters) };
    await trx.updateTable("trips").set({ long_ride_plan: JSON.stringify(start) }).where("trip_id", "=", tripId).execute();
    return;
  }
  // One question (or one count) per ride, whatever happened to it. Off the route the way left is not known: the next
  // map answer tells it. A route change that waits for the driver's answer comes first.
  if (longRideOf(trip) !== null || left.offRoute || left.source !== "google") return;
  if ((trip.route_change as { status?: string } | null)?.status === "pending" || !(await planKnown(trx, trip))) return;
  const plan = planOf(trip);
  if (plan === null) return;
  const done = await soFar(trx, trip, now);
  const verdict = longRideDue(
    { on: true, extraMinutes: settings.extraMinutes, extraPercent: settings.extraPercent, extraKm: settings.extraKm, minDelayMinutes: settings.minDelayMinutes, maxAsks: 1 },
    {
      bookedAhead: trip.kind !== "live", plannedSeconds: plan.seconds, plannedMeters: plan.meters ?? NaN,
      secondsOnBoard: done.seconds, metersOnBoard: done.km === null ? NaN : done.km * 1000, secondsLeft: left.durationSeconds, metersLeft: left.distanceMeters,
      riderWaitSeconds: done.waited, driverLeftRoute: false, asks: [],
    },
  );
  if (!verdict.due || (await neverHere(trx, trip, settings.neverCategories))) return;
  const agreed = Number(trip.fare_minor);
  const seconds = Math.max(0, done.seconds - done.waited) + left.durationSeconds;
  const km = done.km === null ? null : done.km + left.distanceMeters / 1000;
  const max = longRideMaxPrice(agreed, Math.max(0, agreed + (await priceMore(trx, trip, plan, km, seconds)).total), settings.maxRaisePercent);
  if (max === null) return; // nothing to offer
  if (settings.mode === "on") {
    // A blocked rider can change no price (riderModeration.limitedSession.runningRide): she is not asked what she cannot answer.
    const rider = await trx.selectFrom("riders").select("status").where("rider_id", "=", trip.rider_id).executeTakeFirst();
    if (rider?.status !== "active") return;
  }
  const state: LongRideState = {
    askId: newId("lrd", now.getTime()), mode: settings.mode as "measure" | "on", ...(settings.mode === "on" ? { state: "open" as const } : {}),
    agreedMinor: agreed, maxMinor: max, maxRaisePercent: settings.maxRaisePercent, askedAt: now.toISOString(), reasons: verdict.reasons,
    extraSeconds: Math.round(seconds - plan.seconds), ...(km === null || plan.meters === null ? {} : { extraMeters: Math.round(km * 1000 - plan.meters) }),
  };
  if (settings.mode === "measure") {
    await trx.updateTable("trips").set({ long_ride: JSON.stringify(state) }).where("trip_id", "=", tripId).execute();
    return;
  }
  await writeLongRide(trx, trip, state, now);
  await pushLongRide(trx, trip, state, now);
  await scheduleTimer(trx, { kind: LONG_RIDE_REMIND, refId: tripId, dueAt: new Date(now.getTime() + settings.reminderMinutes * 60_000), payload: {} });
}

/** The new state and its event. No new version (contract.json#longRide.projection): an open command of either app stays good. */
async function writeLongRide(trx: Trx, trip: TripRow, state: LongRideState, now: Date): Promise<TripRow> {
  const updated = await trx.updateTable("trips").set({ long_ride: JSON.stringify(state) }).where("trip_id", "=", trip.trip_id).returningAll().executeTakeFirstOrThrow();
  const sequence = Number(updated.sequence) + 1;
  await appendTripEvent(trx, { tripId: trip.trip_id, kind: "trip_projection", version: updated.version, occurredAt: now, projection: tripProjection(updated, "admin", { forEvent: true, sequence }) });
  return { ...updated, sequence: String(sequence) };
}

async function pushLongRide(trx: Trx, trip: Pick<TripRow, "trip_id" | "rider_id" | "zone_id">, state: LongRideState, now: Date): Promise<void> {
  // contract.json#longRide.textRule: only the km = the words about the way, else the words about the time.
  const title = state.reasons.length > 0 && state.reasons.every((r) => r === "km") ? LR.texts.titleKm : LR.texts.title;
  const lang = await noticeLanguage(trx, { actor: "rider", id: trip.rider_id }, trip.zone_id);
  await notify(trx, {
    audience: "rider", subjectId: trip.rider_id, kind: RIDER_TRIP_PUSH.kind, title: title[lang], body: LR.texts.pushBody[lang],
    deepLink: `movera://trips/${trip.trip_id}`, tripId: trip.trip_id, data: { tripId: trip.trip_id, moment: "long_ride", texts: { title, body: LR.texts.pushBody } },
  }, now);
}

/** One reminder while she has not answered. */
export const longRideRemindHandler: TimerHandler = async (trx, timer) => {
  const trip = await lockTripNow(trx, timer.refId);
  const state = trip ? longRideOf(trip) : null;
  if (!trip || state?.state !== "open" || !ONBOARD.includes(trip.status)) return;
  await pushLongRide(trx, trip, state, timer.firedAt);
};

export type LongRideAnswerBody = { askId: string; answer: "accept" | "continue" };
export const notOpen = () => new ApiError("conflict", "This question is no longer open.", { reason: "long_ride_not_open" });

/** The open question this answer is for, or null. */
export function openQuestion(trip: TripRow, askId: string): LongRideState | null {
  const s = longRideOf(trip);
  return s?.mode === "on" && s.askId === askId && s.state === "open" && ONBOARD.includes(trip.status) ? s : null;
}

/**
 * The rider's answer, with the ride locked: of two answers, or an answer and the end of the ride, the first one counts.
 * `prepared` = the extra card hold placed before this transaction (payments/longRideHold.ts); null when none was needed.
 */
export async function answerLongRide(trx: Trx, riderId: string, tripId: string, body: LongRideAnswerBody, prepared: PreparedExtra | null, now: Date): Promise<TripRow> {
  const trip = await lockOwnTrip(trx, tripId, { actor: "rider", subjectId: riderId });
  const wanted = body.answer === "accept" ? "accepted" : "continued";
  const s = longRideOf(trip);
  if (s?.mode === "on" && s.askId === body.askId && s.state === wanted) return trip; // the same answer again
  const open = openQuestion(trip, body.askId);
  if (open === null) throw notOpen();
  const next: LongRideState = { ...open, state: wanted, answeredAt: now.toISOString() };
  if (wanted === "accepted") {
    await recordExtraHold(trx, { ...trip, long_ride: next }, { total_minor: trip.fare_minor, fare_lines: trip.fare_lines }, `long_ride:${open.askId}`, now, prepared);
    // A price the driver was already shown was worked out without the accept: he gets a new one (409 price_changed).
    await trx.deleteFrom("complete_previews").where("trip_id", "=", tripId).execute();
  }
  await cancelTimer(trx, LONG_RIDE_REMIND, tripId);
  return writeLongRide(trx, trip, next, now);
}

/** The bank refused the higher hold: the agreed price stays and she is not asked again. */
export async function declineLongRide(trx: Trx, tripId: string, askId: string, now: Date): Promise<void> {
  const trip = await lockTripNow(trx, tripId);
  const open = trip ? openQuestion(trip, askId) : null;
  if (!trip || open === null) return;
  await cancelTimer(trx, LONG_RIDE_REMIND, tripId);
  await writeLongRide(trx, trip, { ...open, state: "declined", answeredAt: now.toISOString() }, now);
}

type Priced = { fare_minor?: number; fare_lines?: string; driver_earnings_minor?: number; commission_minor?: number };

/**
 * At the drop-off after an accept: the real price of the ride, never above the accepted maximum and never below the agreed
 * price, as one fare line "delay" on top of `money` (the agreed price with its stop waiting). The driver gets his normal
 * share of the extra part, Movera its normal commission. Nothing accepted, or nothing above: `money` as it is.
 */
export async function withLongRide<M extends Priced>(ex: Executor, trip: TripRow, money: M, now: Date): Promise<M> {
  const s = longRideOf(trip);
  if (s?.mode !== "on") return money;
  const answer: LongRideAnswer = s.state === "accepted" ? "accept" : null;
  if (answer === null) return money;
  const plan = planOf(trip);
  if (plan === null) return money; // no map answer since the route change: nothing is known to be longer
  const agreed = Number(trip.fare_minor);
  const done = await soFar(ex, trip, now);
  const more = await priceMore(ex, trip, plan, done.km, Math.max(0, done.seconds - done.waited));
  const extra = longRideFinalPrice(agreed, answer, s.maxMinor, Math.max(0, agreed + more.total)) - agreed;
  if (extra <= 0) return money;
  const driverPart = Math.max(0, Math.min(extra, Math.round((more.driver * extra) / more.total)));
  const fare = (money.fare_minor ?? agreed) + extra;
  const lines: FareLine[] = [...(money.fare_lines !== undefined ? (JSON.parse(money.fare_lines) as FareLine[]) : ((trip.fare_lines as FareLine[]) ?? [])), { code: "delay", amount: { amountMinor: extra, currency: trip.currency } } as FareLine];
  const earnings = (money.driver_earnings_minor ?? Number(trip.driver_earnings_minor ?? 0)) + driverPart;
  return { ...money, fare_minor: fare, fare_lines: JSON.stringify(lines), driver_earnings_minor: earnings, commission_minor: commissionOf(fare, lines, earnings, Number(trip.pickup_pay_minor ?? 0), Number(trip.driver_bonus_minor ?? 0)) };
}
