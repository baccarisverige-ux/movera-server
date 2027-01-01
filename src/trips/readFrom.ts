import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";

/**
 * contract.json#chat.appStorage.driverFrom: a driver reads the messages and events of a trip from his own accept on.
 * The one place that answers "from which event"; the chat, the event list, the stream and the calls all ask here.
 *
 * Every change of a trip stores its picture (trip_events.projection, the admin view) with the driver it has at that
 * moment, and a trip never goes from one driver to the next without a picture in between that has none. So his accept is
 * the first picture that names him after the last one that does not. By the event's number, not its time: two events can
 * carry the same time. A driver who takes the same trip a second time reads from the second accept on.
 */
const NOTHING_YET = Number.MAX_SAFE_INTEGER;

type Who = { actor: string; subjectId: string };

/** The first event number `who` may read: 1 for the rider and staff; for the trip's driver the number of his accept. */
export async function firstReadableSequence(ex: Executor, trip: Pick<TripRow, "trip_id">, who: Who): Promise<number> {
  if (who.actor !== "driver") return 1;
  const named = sql`projection->'driver'->>'driverId'`;
  const found = await sql<{ first: string | null }>`
    SELECT min(sequence) AS first FROM trip_events
    WHERE trip_id = ${trip.trip_id} AND ${named} = ${who.subjectId} AND sequence > COALESCE((
      SELECT max(sequence) FROM trip_events WHERE trip_id = ${trip.trip_id} AND projection IS NOT NULL AND ${named} IS DISTINCT FROM ${who.subjectId}), 0)`.execute(ex);
  const first = found.rows[0]?.first;
  return first === null || first === undefined ? NOTHING_YET : Number(first);
}

/** Whether the call began while `who` was on the trip: its ringing event is one he may read. The rider and staff: always. */
export async function callIsOf(ex: Executor, trip: Pick<TripRow, "trip_id">, who: Who, callId: string): Promise<boolean> {
  if (who.actor !== "driver") return true;
  const from = await firstReadableSequence(ex, trip, who);
  const rang = await ex.selectFrom("trip_events").select("sequence").where("trip_id", "=", trip.trip_id).where("kind", "=", "call_ringing")
    .where("sequence", ">=", String(from)).where(sql<string>`call->>'callId'`, "=", callId).limit(1).executeTakeFirst();
  return rang !== undefined;
}
