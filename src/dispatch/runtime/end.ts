import { leaveIfGone } from "../../airportQueue/service.js";
import { endBookedNoDriver, planHolderCheck, searchesAgain } from "../../reservations/service.js";
import type { Trx } from "../../db/db.js";
import { appendTripEvent, lockTrip, type TripRow } from "../../db/tripLog.js";
import { ApiError } from "../../http/errors.js";
import { cancelTimer, scheduleTimer, type TimerHandler } from "../../jobs/timers.js";
import { endTripSends } from "../radarSends.js";
import { applyCommand } from "../../trips/commands.js";
import { tripProjection } from "../../trips/projection.js";
import { ROUND, STEP, END, liveEndOf, NO_DRIVER_NEARBY_STEP, type Step, OPEN_STATUSES, lockTripNow } from "./shared.js";
import { pokeAlerts } from "../../alerts/detector.js";
import { overOwesLimit } from "../../drivers/owes.js";
import { NO_DRIVER_FOUND_TEXT } from "../engine.js";
import { LIVE_NO_DRIVER_FOUND_TEXT } from "../searchStop.js";
import { startSearch } from "./start.js";
import { offerView, FeedQueue, closeOpenOffers } from "./offers.js";
import { loadSearch } from "./rounds.js";

/* ---------------------------------------------------------------- rider-waiting steps and the end */

export async function endSearchTimers(trx: Trx, tripId: string) {
  await cancelTimer(trx, ROUND, tripId);
  await cancelTimer(trx, END, tripId);
  await trx.deleteFrom("timers").where("kind", "=", STEP).where("ref_id", "like", `${tripId}:%`).execute();
}

/** A trip that leaves the search some other way (rider cancel, admin cancel): offers withdrawn, timers gone. */
export async function stopSearch(trx: Trx, trip: TripRow, now: Date): Promise<void> {
  const queue = new FeedQueue();
  await closeOpenOffers(trx, trip, "withdrawn", now, queue);
  await queue.flush(trx, now);
  await endSearchTimers(trx, trip.trip_id);
  await endTripSends(trx, trip.trip_id, "trip_over", null, now);
}

/** Puts the step on the rider's projection without a version change (contract.json#dispatch.searchStep). */
async function showStep(trx: Trx, trip: TripRow, step: Step, now: Date) {
  const searchStep = { id: step.id, kind: step.kind, message: step.message, extraMin: step.extraMin ?? null, at: now.toISOString() };
  await trx.updateTable("trips").set({ search_step: JSON.stringify(searchStep) }).where("trip_id", "=", trip.trip_id).execute();
  const updated = await trx.selectFrom("trips").selectAll().where("trip_id", "=", trip.trip_id).executeTakeFirstOrThrow();
  const sequence = Number(updated.sequence) + 1;
  await appendTripEvent(trx, { tripId: trip.trip_id, kind: "trip_projection", version: updated.version, occurredAt: now, projection: { ...tripProjection(updated, "admin", { forEvent: true, sequence }), searchStep } });
}

export const stepHandler: TimerHandler = async (trx, timer) => {
  const now = timer.firedAt;
  const { tripId, stepId } = timer.payload as { tripId: string; stepId: string };
  const trip = await lockTripNow(trx, tripId);
  if (!trip) return;
  const search = await loadSearch(trx, tripId);
  if (!search || !OPEN_STATUSES.includes(trip.status)) return;
  const step = (search.steps as Step[]).find((s) => s.id === stepId);
  if (!step || (search.fired as string[]).includes(stepId)) return;
  const live = trip.kind !== "scheduled";
  // Only a booked ride's busy ends the search at its own time; any other step at or after the end never shows.
  if ((live || step.kind !== "busy") && now.getTime() >= (live ? liveEndOf(search) : search.end_at).getTime()) return;
  const fired = search.fired as string[];
  await trx.updateTable("searches").set({ fired: JSON.stringify([...fired, stepId]), updated_at: now }).where("trip_id", "=", tripId).execute();
  // v0.18.39 §63: busy never ends a live search (its own limit does): it is a message only. Neither busy nor keep_waiting
  // replaces "No driver nearby" once it was shown (it already asks Keep waiting / Cancel free).
  if (live && fired.includes(NO_DRIVER_NEARBY_STEP) && (step.kind === "busy" || step.kind === "keep_waiting")) return;
  if (step.kind === "busy" && !live) {
    await showStep(trx, trip, step, now);
    await expireSearch(trx, tripId, now);
    return;
  }
  await showStep(trx, trip, step, now);
  // v0.18.39 §63: the admin alert no_driver_nearby at the same moment (the sweep reads trips.search_step).
  if (step.kind === "no_driver_nearby") await pokeAlerts(trx, now);
};

export const endHandler: TimerHandler = async (trx, timer) => {
  await expireSearch(trx, timer.refId, timer.firedAt);
};

/** The rider's last search step: no driver was found (contract.json#noDriverNearby). */
const noDriverFoundStep = (message: string, now: Date) => JSON.stringify({ id: "nf", kind: "no_driver_found", message, extraMin: null, at: now.toISOString() });

export async function expireSearch(trx: Trx, tripId: string, now: Date) {
  const locked = await lockTripNow(trx, tripId);
  if (!locked || !OPEN_STATUSES.includes(locked.status)) return;
  let trip = locked;
  const queue = new FeedQueue();
  // v0.18.17 (contract.json#bookLater.plan, owner Q3 "keep searching"): a booked ride's search that ends starts again,
  // until noDriverStopAfterMin after its pickup time; then the ride ends with the booked ending (P17).
  if (await searchesAgain(trx, trip, now)) {
    await closeOpenOffers(trx, trip, "withdrawn", now, queue);
    await queue.flush(trx, now);
    await endSearchTimers(trx, tripId);
    if (trip.status === "offered") trip = await applyCommand(trx, trip, { command: "offer_lapsed", actor: "system", now });
    // A new round asks everyone again (a driver who said no an hour ago may say yes now).
    await trx.updateTable("searches").set({ state: null }).where("trip_id", "=", tripId).execute();
    await startSearch(trx, trip, now);
    return;
  }
  if (trip.kind === "scheduled") return endBookedNoDriver(trx, trip, now);
  // Deep fix 2026-11-02 (MED "search end counts as miss"): the search ending takes the offers back (withdrawn) — the
  // driver did not let them run out, so they never count as missed offers for auto offline.
  await closeOpenOffers(trx, trip, "withdrawn", now, queue);
  await queue.flush(trx, now);
  trip = await trx.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  // S5 J6 (owner 2026-11-13): an end without a paid ride follows only the cancel-fee rules; the admin's change is dropped.
  // ended_at: the card job releases a hold only for a trip with an end time; without one it renews the hold.
  await applyCommand(trx, trip, { command: "expire", actor: "system", now, set: { ended_by_command: "expire", ended_at: now, driver_adjustments_minor: 0, search_step: noDriverFoundStep(LIVE_NO_DRIVER_FOUND_TEXT, now) } });
  await endSearchTimers(trx, tripId);
  await endTripSends(trx, tripId, "search_ended", null, now);
}

/**
 * v0.18.39 §63 (P17, owner "15 min after pickup past"): a booked ride with no driver at pickup + noDriverStopAfterMin.
 * Offers withdrawn, every search timer gone, the trip expired (system expire, no fee) with searchStep no_driver_found.
 * Called by the reservation timer with the trip row locked; `mark` saves reservation.noDriverFound first.
 */
export async function stopBookedNoDriver(trx: Trx, trip: TripRow, now: Date, mark: () => Promise<void>): Promise<TripRow> {
  await stopSearch(trx, trip, now);
  await mark();
  const current = await trx.selectFrom("trips").selectAll().where("trip_id", "=", trip.trip_id).executeTakeFirstOrThrow();
  return applyCommand(trx, current, { command: "expire", actor: "system", now, set: { ended_by_command: "expire", ended_at: now, driver_adjustments_minor: 0, search_step: noDriverFoundStep(NO_DRIVER_FOUND_TEXT, now) } });
}

/** POST /trips/{tripId}/keep-waiting (owner decision 24). */
export async function keepWaiting(trx: Trx, riderId: string, tripId: string, answer: "wait" | "stop", now: Date, cancel: (trip: TripRow) => Promise<TripRow>, expectedVersion?: number): Promise<TripRow> {
  const trip = await lockTrip(trx, tripId);
  if (trip.rider_id !== riderId) throw new ApiError("not_found", "No such trip.", { reason: "trip_not_found" });
  if (expectedVersion !== undefined && expectedVersion !== trip.version) {
    throw new ApiError("version_mismatch", "The trip changed since you last saw it.", { projection: tripProjection(trip, "rider") });
  }
  const search = await loadSearch(trx, tripId);
  const step = trip.search_step as { id: string; kind: string; extraMin: number | null } | null;
  const answered = (search?.answered as string[] | undefined) ?? [];
  const isQuestion = step?.kind === "keep_waiting" || step?.kind === "no_driver_nearby";
  // v0.18.191 (owner 2026-11-30 "Yes, fix both"): "stop" (Cancel free) is always the free rider cancel while the trip is
  // still searching or offered, even when the step was already answered or no question is current. Once per step is
  // only for "wait".
  if (answer === "stop" && search && OPEN_STATUSES.includes(trip.status)) {
    if (isQuestion && !answered.includes(step!.id)) {
      await trx.updateTable("searches").set({ answered: JSON.stringify([...answered, step!.id]), updated_at: now }).where("trip_id", "=", tripId).execute();
    }
    return cancel(trip);
  }
  // v0.18.39 §63: "No driver nearby" asks the same (Keep waiting / Cancel free).
  if (!search || !OPEN_STATUSES.includes(trip.status) || !isQuestion || answered.includes(step!.id)) {
    throw new ApiError("invalid_transition", "There is no question to answer now.", { projection: tripProjection(trip, "rider") });
  }
  await trx.updateTable("searches").set({ answered: JSON.stringify([...answered, step!.id]), updated_at: now }).where("trip_id", "=", tripId).execute();
  // Search limit (owner 2026-12-22): Keep waiting never moves the end of a live search; it changes nothing else.
  if (trip.kind !== "scheduled") return trx.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  const endAt = new Date(search.end_at.getTime() + (step!.extraMin ?? 0) * 60_000);
  const steps = (search.steps as Step[]).map((s) => (s.kind === "busy" && !(search.fired as string[]).includes(s.id) ? { ...s, atSec: Math.max(s.atSec, (endAt.getTime() - search.started_at.getTime()) / 1000) } : s));
  await trx.updateTable("searches").set({ end_at: endAt, steps: JSON.stringify(steps), updated_at: now }).where("trip_id", "=", tripId).execute();
  await scheduleTimer(trx, { kind: END, refId: tripId, dueAt: endAt, payload: {} });
  for (const s of steps.filter((s) => s.kind === "busy" && !(search.fired as string[]).includes(s.id))) {
    await scheduleTimer(trx, { kind: STEP, refId: `${tripId}:${s.id}`, dueAt: new Date(search.started_at.getTime() + s.atSec * 1000), payload: { tripId, stepId: s.id } });
  }
  return trx.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
}

/**
 * S5 J8 (debtModel.driverOwes.cashOffers "it applies at once"): his open offers of pay-in-car trips are withdrawn while
 * he is at or over the owes-limit (re-checked here, so a payment that came first leaves them). Same lock order and feed
 * events as withdrawHandler; card, Apple Pay and wallet offers are not touched.
 */
export const withdrawCashHandler: TimerHandler = async (trx, timer) => {
  const driverId = timer.refId;
  const now = timer.firedAt;
  const open = await trx.selectFrom("offers").innerJoin("trips", "trips.trip_id", "offers.trip_id").select(["offers.trip_id", "trips.zone_id", "trips.payment_method"])
    .where("offers.driver_id", "=", driverId).where("offers.status", "=", "open").where("trips.payment_method", "=", "cash").orderBy("offers.trip_id").execute();
  if (open.length === 0) return;
  const queue = new FeedQueue();
  for (const head of open) {
    if (!(await overOwesLimit(trx, head, [driverId])).has(driverId)) continue;
    const trip = await lockTripNow(trx, head.trip_id);
    if (!trip) continue;
    const offers = await trx.selectFrom("offers").selectAll().where("trip_id", "=", head.trip_id).where("driver_id", "=", driverId).where("status", "=", "open").forUpdate().execute();
    for (const offer of offers) {
      await trx.updateTable("offers").set({ status: "withdrawn", version: offer.version + 1, answered_at: now }).where("offer_id", "=", offer.offer_id).execute();
      queue.push(driverId, "offer_withdrawn", offerView({ ...offer, status: "withdrawn", version: offer.version + 1 }, trip));
    }
    const left = await trx.selectFrom("offers").select((eb) => eb.fn.countAll<string>().as("n")).where("trip_id", "=", head.trip_id).where("status", "=", "open").executeTakeFirstOrThrow();
    if (Number(left.n) === 0 && trip.status === "offered") await scheduleTimer(trx, { kind: ROUND, refId: head.trip_id, dueAt: now, payload: {} });
  }
  await queue.flush(trx, now);
};

/**
 * Every way a driver goes offline or is blocked plans this job: his open offers on other trips are closed, one trip at a
 * time (trip → offer → driver), and each booked ride he holds is looked at again (reservations/service.ts planHolderCheck).
 */
export const withdrawHandler: TimerHandler = async (trx, timer) => {
  const driverId = timer.refId;
  const now = timer.firedAt;
  // v0.18.145: a driver who went offline leaves the airport line now (the line is told).
  await leaveIfGone(trx, driverId, now);
  const held = await trx.selectFrom("trips").select("trip_id").where("driver_id", "=", driverId).where("kind", "=", "scheduled").where("status", "=", "accepted").orderBy("trip_id").execute();
  for (const { trip_id } of held) {
    const trip = await lockTripNow(trx, trip_id);
    if (trip?.driver_id === driverId) await planHolderCheck(trx, trip, now);
  }
  const open = await trx.selectFrom("offers").select(["offer_id", "trip_id"]).where("driver_id", "=", driverId).where("status", "=", "open").orderBy("trip_id").execute();
  const queue = new FeedQueue();
  for (const { trip_id } of open) {
    const trip = await lockTripNow(trx, trip_id);
    if (!trip) continue;
    const offers = await trx.selectFrom("offers").selectAll().where("trip_id", "=", trip_id).where("driver_id", "=", driverId).where("status", "=", "open").forUpdate().execute();
    for (const offer of offers) {
      await trx.updateTable("offers").set({ status: "withdrawn", version: offer.version + 1, answered_at: now }).where("offer_id", "=", offer.offer_id).execute();
      queue.push(driverId, "offer_withdrawn", offerView({ ...offer, status: "withdrawn", version: offer.version + 1 }, trip));
    }
    const left = await trx.selectFrom("offers").select((eb) => eb.fn.countAll<string>().as("n")).where("trip_id", "=", trip_id).where("status", "=", "open").executeTakeFirstOrThrow();
    if (Number(left.n) === 0 && trip.status === "offered") await scheduleTimer(trx, { kind: ROUND, refId: trip_id, dueAt: now, payload: {} });
  }
  await queue.flush(trx, now);
};
