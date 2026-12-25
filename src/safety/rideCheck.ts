import { sql, type Selectable } from "kysely";
import type { Executor, Trx } from "../db/db.js";
import type { RideChecksTable } from "../db/schema.js";
import { lockTrip, type TripRow } from "../db/tripLog.js";
import { lockTripNow } from "../dispatch/runtime.js";
import { ApiError, notFound } from "../http/errors.js";
import { cancelTimer, scheduleTimer, type TimerHandler } from "../jobs/timers.js";
import { tripProjection } from "../trips/projection.js";
import { appendIncidentEvent, ESCALATE_MS, INCIDENT_ESCALATE, openIncident, openOf, SAFETY, type IncidentRow } from "./incidents.js";
import { rideCheckSettings } from "../trips/onTripSettings.js";
import { sendRideCheckEvent, type ServerRideCheck } from "./rideCheckServer.js";
import { detailColumns, detailFields, isSilentReport, mergeDetails, type RideCheckDetails } from "./rideCheckDetails.js";

/**
 * Ride check answers (contract v0.12.0 §22, owner safety part 2 decisions 2026-10-28).
 *
 * The apps open the "Is everything OK?" card themselves and report each check: once when it shows (no answer), once
 * with the answer. ok is only kept here (ride_checks, on the trip). need_help opens or joins the trip's one open
 * ride_check incident with the alarm (rings like an SOS, escalates after 2 minutes untaken). A shown check with no
 * answer within noAnswerSeconds opens that incident without the alarm (the cases list, no sound, never escalated).
 *
 * v0.18.285 (contract.json#safety.rideCheck.details): the reason, the follow-up answers and the person's words are kept on
 * the check and on its case. An ok with a reason in silentCaseReasons is a report: it opens or joins the same one case
 * without the alarm (rideCheck.answer reported), once per check.
 */

type RideCheckRules = { noAnswerSeconds: number; riderStatuses: string[]; driverStatuses: string[]; completedWithinMinutes: number };
const RULES = (SAFETY as unknown as { rideCheck: RideCheckRules }).rideCheck;
export const RIDE_CHECK_NO_ANSWER = "ride_check_no_answer";
/** The contract's default; v0.18.9: each zone's DriverAppConfig.rideCheck.noAnswerSeconds is used (contract.json#onTrip.rideCheck). */
export const NO_ANSWER_MS = RULES.noAnswerSeconds * 1000;
const KIND = "ride_check";

type Side = "rider" | "driver";
type Answer = "ok" | "need_help";
type Position = { lat: number; lng: number; accuracyM?: number; at: string };
export type RideCheckBody = { checkId: string; trigger: string; at: string; answer?: Answer | undefined; position?: Position | undefined; details?: RideCheckDetails | undefined };
type CheckRow = Selectable<RideChecksTable>;

const timerRef = (tripId: string, side: Side, checkId: string) => `${tripId}|${side}|${checkId}`;

/** v0.18.9: the trip's current server check (TripProjection.rideCheck), when this report answers it. */
const serverCheckOf = (trip: TripRow, checkId: string): ServerRideCheck | null => {
  const check = trip.ride_check as ServerRideCheck | null;
  return check && check.checkId === checkId ? check : null;
};

function mayReport(trip: TripRow, side: Side, now: Date, checkId?: string): boolean {
  // v0.18.9: a server check may be answered within completedWithinMinutes of the end, whatever ended the trip.
  if (checkId && serverCheckOf(trip, checkId)) {
    return trip.ended_at === null || now.getTime() - trip.ended_at.getTime() <= RULES.completedWithinMinutes * 60_000;
  }
  const statuses = side === "rider" ? RULES.riderStatuses : RULES.driverStatuses;
  if (!statuses.includes(trip.status)) return false;
  if (trip.status !== "completed") return true;
  return trip.ended_at !== null && now.getTime() - trip.ended_at.getTime() <= RULES.completedWithinMinutes * 60_000;
}

function rideCheckOf(check: CheckRow, answer: "need_help" | "no_answer" | "reported", answerSeconds?: number) {
  const out: Record<string, unknown> = { checkId: check.check_id, trigger: check.trigger, by: check.side, answer };
  // G7 live fix: the time the person had to answer (the zone's noAnswerSeconds when asked), for the admin's case text.
  if (answer === "no_answer" && answerSeconds !== undefined) out["answerSeconds"] = answerSeconds;
  if (check.shown_at) out["shownAt"] = check.shown_at.toISOString();
  if (answer !== "no_answer" && check.answered_at) out["answeredAt"] = check.answered_at.toISOString();
  return { ...out, ...detailFields(check) };
}

async function updateIncident(trx: Trx, incident: IncidentRow, set: { alarm?: boolean; raised_by?: "rider" | "driver"; rideCheck: Record<string, unknown>; position?: Position | undefined }, now: Date) {
  const updated = await trx
    .updateTable("incidents")
    .set({
      version: sql`version + 1`,
      updated_at: now,
      ride_check: JSON.stringify(set.rideCheck),
      ...(set.alarm !== undefined ? { alarm: set.alarm } : {}),
      ...(set.raised_by ? { raised_by: set.raised_by } : {}),
      ...(set.position && !incident.position ? { position: JSON.stringify(set.position) } : {}),
    })
    .where("incident_id", "=", incident.incident_id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await appendIncidentEvent(trx, updated, "incident_updated", now);
  return updated;
}

/** need_help: open the trip's ride_check incident with the alarm, turn a silent one into an alarm, or join an alarm one. */
async function raiseHelp(trx: Trx, trip: TripRow, check: CheckRow, position: Position | undefined, now: Date): Promise<string> {
  const open = await openOf(trx, trip.trip_id, KIND);
  if (!open) {
    const row = await openIncident(trx, trip, { kind: KIND, raisedBy: check.side, position, alarm: true, rideCheck: rideCheckOf(check, "need_help") }, now);
    return row.incident_id;
  }
  if (!open.alarm) {
    await updateIncident(trx, open, { alarm: true, raised_by: check.side, rideCheck: rideCheckOf(check, "need_help"), position }, now);
    if (open.status === "open") await scheduleTimer(trx, { kind: INCIDENT_ESCALATE, refId: open.incident_id, dueAt: new Date(now.getTime() + ESCALATE_MS) });
  } else if (caseOf(open)?.["answer"] !== "need_help") {
    // It already rings because nobody answered (the zone's noAnswerAlarm): now it says who asks for help, and why.
    await updateIncident(trx, open, { raised_by: check.side, rideCheck: rideCheckOf(check, "need_help"), position }, now);
  }
  return open.incident_id;
}

const caseOf = (incident: IncidentRow | undefined) => incident?.ride_check as Record<string, unknown> | null | undefined;
const isCaseOf = (rc: Record<string, unknown> | null | undefined, check: CheckRow) => rc?.["checkId"] === check.check_id && rc["by"] === check.side;

/**
 * v0.18.285 (contract.json#safety.rideCheck.silentCase): a reason the safety team must see, without the alarm. Opens the
 * trip's ride_check case, or joins it: a no-answer case now reads the report and keeps its own alarm; a case someone
 * reported or asked help on keeps its words (both checks are in the admin's list).
 */
async function raiseReport(trx: Trx, trip: TripRow, check: CheckRow, position: Position | undefined, now: Date): Promise<string> {
  // Locked, so a case the admin closes at this moment is not taken for an open one (the report gets a case of its own).
  const open = await trx.selectFrom("incidents").selectAll().where("trip_id", "=", trip.trip_id).where("kind", "=", KIND).where("status", "in", ["open", "investigating"]).forUpdate().executeTakeFirst();
  if (!open) {
    return (await openIncident(trx, trip, { kind: KIND, raisedBy: check.side, position, alarm: false, rideCheck: rideCheckOf(check, "reported") }, now)).incident_id;
  }
  const rc = caseOf(open);
  if (rc?.["answer"] === "no_answer") {
    await updateIncident(trx, open, { raised_by: check.side, rideCheck: { ...rideCheckOf(check, "reported"), ...(isCaseOf(rc, check) ? { lateAnswer: "ok" } : {}) }, position }, now);
  }
  return open.incident_id;
}

/** The check's own open case follows it: a late ok on a no-answer case (the admin closes it), and newer details. */
async function refreshCase(trx: Trx, check: CheckRow, answered: boolean, detailsChanged: boolean, now: Date): Promise<void> {
  if (!check.incident_id) return;
  const incident = await trx.selectFrom("incidents").selectAll().where("incident_id", "=", check.incident_id).forUpdate().executeTakeFirst();
  const rc = caseOf(incident);
  if (!incident || !rc || (incident.status !== "open" && incident.status !== "investigating") || !isCaseOf(rc, check)) return;
  const late = answered && check.no_answer_at !== null && rc["answer"] === "no_answer";
  if (!late && !detailsChanged) return;
  const { reasonCode: _reason, answers: _answers, note: _note, ...rest } = rc;
  await updateIncident(trx, incident, { rideCheck: { ...rest, ...(late ? { lateAnswer: "ok", answeredAt: now.toISOString() } : {}), ...detailFields(check) } }, now);
}

/**
 * B1.22 supervisor N1: the endpoint is outside the write limit, so the app's own checks (origin app; the server's scan
 * checks never count) are capped per trip and side. The trip row is locked, so the count cannot race. Returns the
 * newest app check once the trip and side hold `max` of them, else null.
 */
async function appCapReached(trx: Trx, tripId: string, side: Side, max: number): Promise<CheckRow | null> {
  const own = trx.selectFrom("ride_checks").where("trip_id", "=", tripId).where("side", "=", side).where("origin", "=", "app");
  const held = await trx.selectFrom(own.select("check_id").limit(max).as("held")).select(sql<string>`count(*)`.as("n")).executeTakeFirstOrThrow();
  if (Number(held.n) < max) return null;
  return own.selectAll().orderBy("created_at", "desc").orderBy("check_id", "desc").limit(1).executeTakeFirstOrThrow();
}

export async function reportRideCheck(trx: Trx, who: { actor: Side; subjectId: string }, tripId: string, body: RideCheckBody, now: Date, appMaxPerTrip: number) {
  const trip = await lockTrip(trx, tripId);
  const own = who.actor === "rider" ? trip.rider_id === who.subjectId : trip.driver_id === who.subjectId;
  if (!own) throw notFound("No such trip.", "trip_not_found");
  if (!mayReport(trip, who.actor, now, body.checkId)) {
    throw new ApiError("invalid_transition", "Ride check works only during the trip.", { reason: "trip_not_live", projection: tripProjection(trip, who.actor) });
  }
  const position = body.position;
  let check = await trx.selectFrom("ride_checks").selectAll().where("trip_id", "=", tripId).where("side", "=", who.actor).where("check_id", "=", body.checkId).executeTakeFirst();
  if (!check) {
    const newest = serverCheckOf(trip, body.checkId) ? null : await appCapReached(trx, tripId, who.actor, appMaxPerTrip);
    const report = isSilentReport(body.answer, body.details ?? {});
    if (newest && body.answer !== "need_help" && !report) {
      // Over the cap: no new row, no no-answer timer; the newest app check answers (200, the receipt the apps read).
      return receiptOf(newest, now, false);
    }
    if (newest) {
      // I need help and a report (silentCaseReasons) are never dropped: the trip's ride_check case opens, without a new row.
      const { reasonCode, answers, note } = body.details ?? {};
      const asked: CheckRow = { trip_id: tripId, side: who.actor, check_id: body.checkId, trigger: body.trigger, subject_id: who.subjectId, origin: "app", shown_at: null, answer: report ? "ok" : "need_help", answered_at: now, no_answer_at: null, position: position ? JSON.stringify(position) : null, incident_id: null, created_at: now, reason_code: reasonCode ?? null, details: answers ?? null, note: note ?? null };
      const incidentId = await (report ? raiseReport : raiseHelp)(trx, trip, asked, position, now);
      // Without a row its details are kept only when the case took this check's words.
      const kept = await trx.selectFrom("incidents").select("ride_check").where("incident_id", "=", incidentId).executeTakeFirst();
      return receiptOf({ ...asked, incident_id: incidentId }, now, isCaseOf(kept?.ride_check as Record<string, unknown> | null | undefined, asked));
    }
    check = await trx
      .insertInto("ride_checks")
      .values({
        trip_id: tripId,
        side: who.actor,
        check_id: body.checkId,
        trigger: body.trigger,
        subject_id: who.subjectId,
        shown_at: body.answer ? null : now,
        position: position ? JSON.stringify(position) : null,
        created_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    if (!body.answer) {
      const seconds = (await rideCheckSettings(trx, trip.zone_id)).noAnswerSeconds;
      await scheduleTimer(trx, { kind: RIDE_CHECK_NO_ANSWER, refId: timerRef(tripId, who.actor, body.checkId), dueAt: new Date(now.getTime() + seconds * 1000) });
    }
  }

  const next: Answer | null = body.answer === undefined ? check.answer : check.answer === "need_help" ? "need_help" : body.answer;
  const answered = next !== check.answer;
  const details = mergeDetails(check, body.details);
  if (answered || details) {
    const reportedBefore = isSilentReport(check.answer, detailFields(check));
    if (answered) await cancelTimer(trx, RIDE_CHECK_NO_ANSWER, timerRef(tripId, who.actor, body.checkId));
    check = await trx
      .updateTable("ride_checks")
      .set({ ...(answered ? { answer: next, answered_at: now } : {}), ...(position && !check.position ? { position: JSON.stringify(position) } : {}), ...(details ? detailColumns(details) : {}) })
      .where("trip_id", "=", tripId)
      .where("side", "=", who.actor)
      .where("check_id", "=", body.checkId)
      .returningAll()
      .executeTakeFirstOrThrow();
    let incidentId = check.incident_id;
    const at = position ?? (check.position as Position | null) ?? undefined;
    if (answered && next === "need_help") {
      incidentId = await raiseHelp(trx, trip, check, at, now);
    } else if (isSilentReport(check.answer, detailFields(check)) && !reportedBefore) {
      incidentId = await raiseReport(trx, trip, check, at, now);
    } else {
      await refreshCase(trx, check, answered, details !== null, now);
    }
    // v0.18.9: the answer to a server check shows on the trip for both apps and the admin (no version change).
    const server = serverCheckOf(trip, body.checkId);
    if (answered && server && next) {
      await trx.updateTable("trips").set({ ride_check: JSON.stringify({ ...server, answers: { ...server.answers, [who.actor]: next } }) }).where("trip_id", "=", tripId).execute();
      await sendRideCheckEvent(trx, tripId, now);
    }
    if (incidentId !== check.incident_id) {
      check = await trx
        .updateTable("ride_checks")
        .set({ incident_id: incidentId })
        .where("trip_id", "=", tripId)
        .where("side", "=", who.actor)
        .where("check_id", "=", body.checkId)
        .returningAll()
        .executeTakeFirstOrThrow();
    }
  }
  return receiptOf(check, now);
}

/** `kept` false = this check has no row and its details are nowhere (over the cap): never detailsStored. */
function receiptOf(check: CheckRow, now: Date, kept = true) {
  const out: Record<string, unknown> = { checkId: check.check_id, tripId: check.trip_id, receivedAt: now.toISOString() };
  if (check.answer) out["answer"] = check.answer;
  if (check.incident_id) out["incidentId"] = check.incident_id;
  if (kept && Object.keys(detailFields(check)).length > 0) out["detailsStored"] = true;
  return out;
}

/** Two minutes after the card showed, still no answer: open (or join) the trip's ride_check case without the alarm. */
export const noAnswerHandler: TimerHandler = async (trx, timer) => {
  const [tripId, side, checkId] = timer.refId.split("|") as [string, Side, string];
  const trip = await lockTripNow(trx, tripId);
  if (!trip) return;
  const check = await trx.selectFrom("ride_checks").selectAll().where("trip_id", "=", tripId).where("side", "=", side).where("check_id", "=", checkId).executeTakeFirst();
  if (!check || check.answer !== null || check.no_answer_at !== null) return;
  const now = timer.firedAt;
  const open = await openOf(trx, tripId, KIND);
  // v0.18.9 (contract.json#onTrip.rideCheck): the zone's noAnswerAlarm (default false = the safety list without sound, as v0.12.0).
  const zoneRules = await rideCheckSettings(trx, trip.zone_id);
  const alarm = zoneRules.noAnswerAlarm;
  const pos = (typeof check.position === "string" ? JSON.parse(check.position) : check.position) as { answerSeconds?: unknown } | null;
  const answerSeconds = typeof pos?.answerSeconds === "number" ? pos.answerSeconds : zoneRules.noAnswerSeconds;
  let incidentId = open?.incident_id;
  if (!incidentId) {
    incidentId = (await openIncident(trx, trip, { kind: KIND, raisedBy: "system", position: (check.position as Position | null) ?? undefined, alarm, rideCheck: rideCheckOf(check, "no_answer", answerSeconds) }, now)).incident_id;
    if (alarm) await scheduleTimer(trx, { kind: INCIDENT_ESCALATE, refId: incidentId, dueAt: new Date(now.getTime() + ESCALATE_MS) });
  }
  await trx.updateTable("ride_checks").set({ no_answer_at: now, incident_id: incidentId }).where("trip_id", "=", tripId).where("side", "=", side).where("check_id", "=", checkId).execute();
  // v0.18.9: a server check nobody answered in time shows the safety alert on the trip.
  const server = serverCheckOf(trip, checkId);
  if (server && !server.alertedAt) {
    await trx.updateTable("trips").set({ ride_check: JSON.stringify({ ...server, alertedAt: now.toISOString() }) }).where("trip_id", "=", tripId).execute();
    await sendRideCheckEvent(trx, tripId, now);
  }
};

/** After a server start an open question waits at least this long before "no answer" counts. */
export const START_EXTRA_MS = 60_000;

/**
 * At every server start (main.ts, before the worker): while the server was away no answer could reach it, so a question
 * whose time ran out, or runs out in the next minute, waits until a minute from now. The phones send their OK in that
 * time and no safety case opens for people who answered. Once per question (`startExtra`), so a server that starts again
 * and again never holds back a case; a question with more time left, or a failing timer, keeps its time.
 */
export async function giveOpenQuestionsTime(ex: Executor, now: Date = new Date()): Promise<number> {
  const until = new Date(now.getTime() + START_EXTRA_MS);
  const result = await ex
    .updateTable("timers")
    .set({ due_at: until, payload: sql`payload || '{"startExtra": true}'::jsonb` })
    .where("kind", "=", RIDE_CHECK_NO_ANSWER)
    .where("due_at", "<", until)
    .where("attempts", "=", 0)
    .where(sql<boolean>`NOT (payload ? 'startExtra')`)
    .executeTakeFirst();
  return Number(result.numUpdatedRows);
}

export const rideCheckHandlers: Record<string, TimerHandler> = { [RIDE_CHECK_NO_ANSWER]: noAnswerHandler };
