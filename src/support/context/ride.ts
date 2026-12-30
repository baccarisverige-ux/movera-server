import { sql } from "kysely";
import type { TripRow } from "../../db/tripLog.js";
import { TRACE_KEEP_MS } from "../../trips/path.js";
import { traceKm } from "../../trips/ride/settings.js";
import { firstNameOf } from "../desk.js";
import { iso, known, list, money, named, NONE, notReadable, parts, present, type Part, type ReadContext } from "./parts.js";

/** contract.json#ticketContext, TicketContextRide: the ticket's own ride. No position, no closing note of a safety case. */
export async function rideContext(c: ReadContext, trip: TripRow | undefined): Promise<Part> {
  if (!trip) return NONE;
  const facts = await parts(c, "ride", {
    safetyCases: async () => (c.seesSafety ? safetyCases(c, trip.trip_id) : notReadable("no_right")),
    rideChecks: async () => (c.seesSafety ? rideChecks(c, trip.trip_id) : notReadable("no_right")),
    refunds: () => refunds(c, trip.trip_id),
    cleaningClaim: () => cleaningClaim(c, trip.trip_id),
    reviews: () => reviews(c, trip.trip_id),
    flag: () => flag(c, trip),
    notes: () => notes(c, trip.trip_id),
    earlierDrivers: () => earlierDrivers(c, trip),
    routeChanges: () => routeChanges(c, trip),
    driven: () => driven(c, trip),
  });
  return present({ tripId: trip.trip_id, status: trip.status, ...facts });
}

async function safetyCases({ db }: ReadContext, tripId: string): Promise<Part> {
  const rows = await db.selectFrom("incidents").select(["incident_id", "kind", "status", "raised_by", "opened_at", "pressed_at"]).where("trip_id", "=", tripId).orderBy("opened_at", "desc").execute();
  return list(rows.map((r) => known({ incidentId: r.incident_id, kind: r.kind, status: r.status, raisedBy: r.raised_by, at: iso(r.opened_at), pressedAt: iso(r.pressed_at) })));
}

async function rideChecks({ db }: ReadContext, tripId: string): Promise<Part> {
  const rows = await db.selectFrom("ride_checks").select(["check_id", "trigger", "side", "answer", "no_answer_at", "incident_id", "created_at"]).where("trip_id", "=", tripId).orderBy("created_at", "desc").execute();
  return list(rows.map((r) => known({
    checkId: r.check_id, trigger: r.trigger, side: r.side, at: iso(r.created_at), incidentId: r.incident_id,
    answer: r.answer ?? (r.no_answer_at ? "no_answer" : "waiting"),
  })));
}

export async function refunds({ db }: Pick<ReadContext, "db">, tripId: string): Promise<Part> {
  const rows = await db.selectFrom("refunds").select(["refund_id", "amount_minor", "currency", "status", "reason_code", "created_at"]).where("trip_id", "=", tripId).orderBy("created_at", "desc").execute();
  return list(rows.map((r) => known({ refundId: r.refund_id, amount: money(r.amount_minor, r.currency), status: r.status, reasonCode: r.reason_code, at: iso(r.created_at) })));
}

export async function cleaningClaim({ db }: Pick<ReadContext, "db">, tripId: string): Promise<Part> {
  const r = await db.selectFrom("cleaning_claims").select(["claim_id", "state", "amount_asked_minor", "amount_approved_minor", "currency", "asked_at"]).where("trip_id", "=", tripId).executeTakeFirst();
  if (!r) return NONE;
  return present(known({
    claimId: r.claim_id, claimState: r.state, askedAmount: money(r.amount_asked_minor, r.currency), at: iso(r.asked_at),
    approvedAmount: r.amount_approved_minor === null ? undefined : money(r.amount_approved_minor, r.currency),
  }));
}

async function reviews({ db }: ReadContext, tripId: string): Promise<Part> {
  const rows = await db.selectFrom("ratings").select(["rater", "stars", "comment", "tags", "hidden", "at"]).where("trip_id", "=", tripId).orderBy("at", "desc").execute();
  return list(rows.map((r) => known({ from: r.rater, stars: r.stars, comment: r.comment, tags: r.tags.length ? r.tags : undefined, hidden: r.hidden, at: iso(r.at) })));
}

async function adminName({ db }: ReadContext, adminId: string | undefined): Promise<string | undefined> {
  if (!adminId) return undefined;
  return firstNameOf((await db.selectFrom("admins").select("first_name").where("admin_id", "=", adminId).executeTakeFirst())?.first_name);
}

async function flag(c: ReadContext, trip: TripRow): Promise<Part> {
  const f = trip.admin_flag as { flagged?: boolean; reason?: string; by?: string; at?: string } | null;
  if (f?.flagged !== true) return NONE;
  return present(known({ reason: f.reason, at: f.at, byName: await adminName(c, f.by) }));
}

async function notes({ db }: ReadContext, tripId: string): Promise<Part> {
  const rows = await db.selectFrom("admin_trip_notes").leftJoin("admins", "admins.admin_id", "admin_trip_notes.admin_id")
    .select(["admin_trip_notes.note_id", "admin_trip_notes.text", "admin_trip_notes.at", "admins.first_name"]).where("admin_trip_notes.trip_id", "=", tripId).orderBy("admin_trip_notes.at", "desc").execute();
  return list(rows.map((r) => known({ noteId: r.note_id, text: r.text, at: iso(r.at), byName: firstNameOf(r.first_name) })));
}

/** The drivers who had the ride before the present one: the event history names each, his own cancel says when and why he left. */
async function earlierDrivers({ db }: ReadContext, trip: TripRow): Promise<Part> {
  const had = await sql<{ driver_id: string; took_at: Date }>`SELECT projection->'driver'->>'driverId' AS driver_id, min(occurred_at) AS took_at FROM trip_events
    WHERE trip_id = ${trip.trip_id} AND projection->'driver'->>'driverId' IS NOT NULL GROUP BY 1`.execute(db);
  const cancels = await db.selectFrom("driver_cancels").select(["driver_id", "at", "reason_code"]).where("trip_id", "=", trip.trip_id).orderBy("at").execute();
  const found = new Map<string, { tookAt?: Date; leftAt?: Date; reason?: string }>();
  for (const r of had.rows) found.set(r.driver_id, { tookAt: r.took_at });
  for (const id of trip.cancelled_driver_ids ?? []) if (!found.has(id)) found.set(id, {});
  for (const r of cancels) found.set(r.driver_id, { ...found.get(r.driver_id), leftAt: r.at, reason: r.reason_code });
  // The driver the ride has, or ended with, is not an earlier one, unless he left it himself and another one never came.
  if (trip.driver_id) found.delete(trip.driver_id);
  if (found.size === 0) return NONE;
  const people = await db.selectFrom("drivers").select(["driver_id", "first_name", "erased_at"]).where("driver_id", "in", [...found.keys()]).execute();
  const time = (x: { tookAt?: Date; leftAt?: Date }) => (x.tookAt ?? x.leftAt)?.getTime() ?? 0;
  return list([...found].sort(([, a], [, b]) => time(a) - time(b)).map(([driverId, x]) =>
    known({ driverId, ...named(people.find((p) => p.driver_id === driverId)), tookAt: iso(x.tookAt), leftAt: iso(x.leftAt), leftReason: x.reason })));
}

type Place = { address?: string; lat: number; lng: number };
type Change = { changeId: string; status: string; askedAt: string; answeredAt?: string; answeredBy?: string; pickup?: Place; dropoff: Place; stops?: Place[]; total?: unknown; difference?: unknown };
const place = (p: Place | undefined) => (p ? known({ address: p.address, lat: p.lat, lng: p.lng }) : undefined);

/** Every change: the ride keeps the last one, the event history the end of each one before it. */
export async function routeChanges({ db }: Pick<ReadContext, "db">, trip: TripRow): Promise<Part> {
  const rows = await sql<{ change: Change }>`SELECT DISTINCT ON (projection->'routeChange'->>'changeId') projection->'routeChange' AS change FROM trip_events
    WHERE trip_id = ${trip.trip_id} AND projection->'routeChange'->>'changeId' IS NOT NULL ORDER BY projection->'routeChange'->>'changeId', sequence DESC`.execute(db);
  const all = new Map(rows.rows.map((r) => [r.change.changeId, r.change]));
  const last = trip.route_change as Change | null;
  if (last?.changeId) all.set(last.changeId, last);
  return list([...all.values()].sort((a, b) => a.askedAt.localeCompare(b.askedAt)).map((x) => known({
    changeId: x.changeId, status: x.status, askedAt: x.askedAt, answeredAt: x.answeredAt, answeredBy: x.answeredBy,
    pickup: place(x.pickup), dropoff: place(x.dropoff), stops: (x.stops ?? []).map(place), total: x.total, difference: x.difference,
  })));
}

/** contract.json#ticketContext.driven: from the stored positions while they are kept; the booked distance is never sent as driven. */
export async function driven({ db, now }: Pick<ReadContext, "db" | "now">, trip: TripRow): Promise<Part> {
  const since = trip.boarded_at;
  if (!since) return NONE;
  const minutes = Math.round(Math.max(0, (trip.ended_at ?? now).getTime() - since.getTime()) / 6_000) / 10;
  // The cleaning job removes positions by their time, so a ride older than the keep time may have only its last part left.
  const kept = now.getTime() - since.getTime() < TRACE_KEEP_MS;
  const km = kept ? await traceKm(db, trip.trip_id, since) : null;
  return km === null ? notReadable("not_kept", { minutes }) : present({ km: Math.round(km * 10) / 10, minutes });
}
