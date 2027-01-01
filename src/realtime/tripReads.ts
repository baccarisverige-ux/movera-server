import type { Selectable } from "kysely";
import { liveCallId } from "../calls/service.js";
import type { Executor } from "../db/db.js";
import type { TripEventsTable } from "../db/schema.js";
import { tripEventsAfter, type TripRow } from "../db/tripLog.js";
import { firstReadableSequence } from "../trips/readFrom.js";
import { eventEnvelope } from "./events.js";

/**
 * The trip's events as one person may read them: the event list (GET /trips/{tripId}/events) and the live stream both
 * read through here, so there is one rule for both.
 *
 * - The trip's driver reads from his own accept on (trips/readFrom.ts), whatever `after` he sends.
 * - Call set-up data goes out only while its call rings or is answered, and to a driver only for a call of his own time on
 *   the trip. A hidden event still goes out without its data, as a chat message does after the trip, so the numbers
 *   stay whole.
 */
type Who = { actor: string; subjectId: string };
type EventRow = Selectable<TripEventsTable>;

const callIdOf = (row: EventRow) => (row.call as { callId?: string } | null)?.callId;

export async function readTripEvents(
  ex: Executor,
  trip: Pick<TripRow, "trip_id">,
  who: Who,
  after: number,
  limit: number,
  options: { now: Date; hideMessage: boolean; from?: number },
): Promise<Array<{ sequence: number; event: Record<string, unknown> }>> {
  const viewer = who.actor === "rider" || who.actor === "driver" ? who.actor : "admin";
  const from = options.from ?? (await firstReadableSequence(ex, trip, who));
  const rows = await tripEventsAfter(ex, trip.trip_id, Math.max(after, from - 1), limit);
  const mayCall = await callsToSend(ex, trip, viewer, from, rows);
  return rows.map((row) => ({
    sequence: Number(row.sequence),
    event: eventEnvelope(row, viewer, options.now, { hideMessage: options.hideMessage, hideCall: !mayCall(row) }),
  }));
}

/** Read after the rows, so a call that ended in between is over here too. Nothing is asked when no row is about a call. */
async function callsToSend(ex: Executor, trip: Pick<TripRow, "trip_id">, viewer: "rider" | "driver" | "admin", from: number, rows: EventRow[]): Promise<(row: EventRow) => boolean> {
  const ids = [...new Set(rows.map(callIdOf).filter((id) => id !== undefined))];
  if (ids.length === 0) return () => true;
  const live = rows.some((r) => r.kind === "call_signal") ? await liveCallId(ex, trip.trip_id) : null;
  const his = viewer === "driver"
    ? new Set((await ex.selectFrom("trip_events").select("call").where("trip_id", "=", trip.trip_id).where("kind", "=", "call_ringing").where("sequence", ">=", String(from)).execute()).map((r) => (r.call as { callId?: string } | null)?.callId))
    : null;
  return (row) => (his === null || his.has(callIdOf(row))) && (row.kind !== "call_signal" || callIdOf(row) === live);
}
