import { sql, type RawBuilder } from "kysely";
import { inZones, type TicketPersons } from "./persons.js";
import { iso, known, named, NONE, parts, present, TICKET_CONTEXT, zonesFor, type Part, type ReadContext } from "./parts.js";

type Side = "rider" | "driver";
type ReportRow = { kind: string; at: Date; trip_id: string; stars: number | null; words: string | null; outcome: string; ref_type: string; ref_id: string; in_zone: boolean; hidden: boolean };

/**
 * contract.json#ticketContext.reports: what the OTHER side of a ride with this person said or did, by kind. Each line is
 * tied by the ride and by who was on it at that time: a line made before the present driver had the ride is not his.
 */
function reportRows(side: Side, id: string, zones: string[] | null): RawBuilder<ReportRow> {
  const other: Side = side === "rider" ? "driver" : "rider";
  const person = sql.ref(`t.${side}_id`);
  const inZone = inZones(zones, "t.zone_id");
  const onIt = (at: string) => (side === "driver" ? sql`t.accepted_at IS NOT NULL AND ${sql.ref(at)} >= t.accepted_at` : sql`true`);
  const ended = (column: string, done: string[]) => sql`CASE WHEN ${sql.ref(column)} = ANY(${done}) THEN 'ended' ELSE 'open' END`;
  const claims = side === "rider"
    ? sql`UNION ALL SELECT 'cleaning_claim', c.asked_at, t.trip_id, NULL::int, c.words, ${ended("c.state", ["paid", "refused"])}, 'cleaning_claim', c.claim_id, ${inZone}, false
        FROM cleaning_claims c JOIN trips t ON t.trip_id = c.trip_id WHERE c.rider_id = ${id}`
    : sql``;
  return sql<ReportRow>`
    SELECT CASE s.category WHEN 'safety' THEN 'safety_ticket' ELSE 'ride_dispute' END AS kind, s.created_at AS at, t.trip_id, NULL::int AS stars,
        (SELECT m.text FROM ticket_messages m WHERE m.ticket_id = s.ticket_id AND m.sender = ${other} ORDER BY m.n LIMIT 1) AS words,
        ${ended("s.status", ["resolved", "closed"])} AS outcome, 'ticket' AS ref_type, s.ticket_id AS ref_id, ${inZone} AS in_zone, false AS hidden
      FROM support_tickets s JOIN trips t ON t.trip_id = s.trip_id
      WHERE ${person} = ${id} AND s.opened_by = ${other} AND s.category IN ('ride_dispute', 'safety') AND ${onIt("s.created_at")}
    UNION ALL SELECT 'safety_case', i.opened_at, t.trip_id, NULL::int, NULL, ${ended("i.status", ["resolved", "dismissed"])}, 'incident', i.incident_id, ${inZone}, false
      FROM incidents i JOIN trips t ON t.trip_id = i.trip_id WHERE ${sql.ref(`i.${side}_id`)} = ${id} AND i.raised_by = ${other} AND i.kind <> 'ride_check'
    UNION ALL SELECT 'need_help', r.answered_at, t.trip_id, NULL::int, NULL, CASE WHEN i.status IS NULL THEN 'not_kept' WHEN i.status IN ('resolved', 'dismissed') THEN 'ended' ELSE 'open' END,
        CASE WHEN i.incident_id IS NULL THEN 'trip' ELSE 'incident' END, coalesce(i.incident_id, t.trip_id), ${inZone}, false
      FROM ride_checks r JOIN trips t ON t.trip_id = r.trip_id LEFT JOIN incidents i ON i.incident_id = r.incident_id
      WHERE ${person} = ${id} AND r.side = ${other} AND r.answer = 'need_help' AND r.answered_at IS NOT NULL AND ${onIt("r.answered_at")}
    UNION ALL SELECT 'low_rating', g.at, t.trip_id, g.stars, g.comment, 'not_kept', 'trip', t.trip_id, ${inZone}, g.hidden
      FROM ratings g JOIN trips t ON t.trip_id = g.trip_id WHERE ${person} = ${id} AND g.rater = ${other} AND g.stars <= ${TICKET_CONTEXT.lowRatingMaxStars} AND btrim(coalesce(g.comment, '')) <> ''
    UNION ALL SELECT 'block', b.at, t.trip_id, NULL::int, b.reason, CASE WHEN b.removed_at IS NULL THEN 'open' ELSE 'ended' END, 'trip', t.trip_id, ${inZone}, false
      FROM blocked_pairs b JOIN trips t ON t.trip_id = b.trip_id WHERE ${sql.ref(`b.${side}_id`)} = ${id} AND b.blocked_by = ${other}
    ${claims}`;
}

/** First names of the other side by ride; an erased person has the mark and no name. */
async function otherNames({ db }: ReadContext, side: Side, tripIds: string[]): Promise<Map<string, Record<string, unknown>>> {
  if (tripIds.length === 0) return new Map();
  const rows = side === "driver"
    ? await db.selectFrom("trips").innerJoin("riders", "riders.rider_id", "trips.rider_id").select(["trips.trip_id", "riders.first_name", "riders.erased_at"]).where("trips.trip_id", "in", tripIds).execute()
    : await db.selectFrom("trips").innerJoin("drivers", "drivers.driver_id", "trips.driver_id").select(["trips.trip_id", "drivers.first_name", "drivers.erased_at"]).where("trips.trip_id", "in", tripIds).execute();
  return new Map(rows.map((r) => [r.trip_id, named(r)]));
}

const SAFETY_KINDS = ["safety_ticket", "safety_case", "need_help"];

async function reports(c: ReadContext, side: Side, id: string): Promise<Part> {
  const rowsOf = reportRows(side, id, zonesFor(c.who));
  // contract.json#ticketContext.safety: who is not shown the safety kinds gets no line, no count and no zone mark of them,
  // and always the same mark, whether there is one or not.
  const all = c.seesSafety ? rowsOf : sql<ReportRow>`SELECT * FROM (${rowsOf}) every_kind WHERE NOT (kind = ANY(${SAFETY_KINDS}))`;
  const counts = (await sql<{ n: string; outside: string }>`WITH r AS (${all}) SELECT count(*) FILTER (WHERE in_zone) AS n, count(*) FILTER (WHERE NOT in_zone) AS outside FROM r`.execute(c.db)).rows[0]!;
  const marks = { ...(Number(counts.outside) > 0 ? { outsideZones: true } : {}), ...(c.seesSafety ? {} : { safetyHidden: true }) };
  if (Number(counts.n) === 0) return Object.keys(marks).length > 0 ? present({ count: 0, items: [], ...marks }) : NONE;
  const rows = (await sql<ReportRow>`WITH r AS (${all}) SELECT * FROM r WHERE in_zone ORDER BY at DESC, ref_id LIMIT ${TICKET_CONTEXT.reportsLimit}`.execute(c.db)).rows;
  const names = await otherNames(c, side, [...new Set(rows.map((r) => r.trip_id))]);
  return present({
    count: Number(counts.n),
    items: rows.map((r) => {
      const who = names.get(r.trip_id);
      return known({
        kind: r.kind, at: iso(r.at), from: side === "rider" ? "driver" : "rider", fromFirstName: who?.["firstName"], fromErased: who?.["erased"],
        tripId: r.trip_id, stars: r.stars, hidden: r.hidden || undefined, words: r.words?.trim() || undefined, outcome: r.outcome, ref: { type: r.ref_type, id: r.ref_id },
      });
    }),
    ...marks,
  });
}

const RIDER_LEVEL: Record<string, string> = { warning: "warning", paused: "pause", banned: "ban" };
const DRIVER_STATE: Record<string, string> = { on_hold: "pause", suspended: "blocked" };

/** The staff's steps on the account and the automatic low-rating warning, from the audit log; never tied to a report. */
async function warnings({ db }: ReadContext, side: Side, id: string): Promise<Part> {
  const rows = await db.selectFrom("admin_audit").select(["action", "at", "detail"]).where("target_type", "=", side).where("target_id", "=", id)
    .where("action", "in", side === "rider" ? ["rider.moderation", "rider.status", "reviews.warn"] : ["driver.status", "reviews.warn"]).orderBy("at", "desc").execute();
  const items = rows.flatMap((r) => {
    const d = (r.detail ?? {}) as { to?: string; reason?: string; note?: string; until?: string | null };
    const kind = r.action === "reviews.warn" ? "low_rating"
      : r.action === "rider.moderation" ? RIDER_LEVEL[d.to ?? ""]
      : r.action === "rider.status" ? (d.to === "suspended" ? "blocked" : undefined)
      : DRIVER_STATE[d.to ?? ""];
    return kind ? [known({ kind, at: iso(r.at), until: d.until, reason: (d.reason ?? d.note) || undefined })] : [];
  });
  return items.length ? present({ count: items.length, items: items.slice(0, TICKET_CONTEXT.reportsLimit) }) : NONE;
}

/** contract.json#ticketContext.rating: the stored average and number, the spread, the reviews with words. */
async function rating(c: ReadContext, side: Side, id: string): Promise<Part> {
  const { db } = c;
  const other: Side = side === "rider" ? "driver" : "rider";
  const row = side === "rider"
    ? await db.selectFrom("riders").select(["rating_sum", "rating_count"]).where("rider_id", "=", id).executeTakeFirst()
    : await db.selectFrom("drivers").select(["rating_sum", "rating_count"]).where("driver_id", "=", id).executeTakeFirst();
  const count = Number(row?.rating_count ?? 0);
  const from = sql`FROM ratings g JOIN trips t ON t.trip_id = g.trip_id WHERE ${sql.ref(`t.${side}_id`)} = ${id} AND g.rater = ${other} AND NOT g.hidden`;
  const stars = (await sql<{ stars: number; n: string }>`SELECT g.stars, count(*) AS n ${from} GROUP BY g.stars`.execute(db)).rows;
  if (count === 0 && stars.length === 0) return NONE;
  const spread = Object.fromEntries([5, 4, 3, 2, 1].map((s) => [String(s), Number(stars.find((x) => x.stars === s)?.n ?? 0)]));
  const written = (await sql<{ stars: number; words: string; at: Date; trip_id: string }>`SELECT g.stars, btrim(g.comment) AS words, g.at, t.trip_id ${from} AND btrim(coalesce(g.comment, '')) <> '' AND ${inZones(zonesFor(c.who), "t.zone_id")}
    ORDER BY g.at DESC, t.trip_id LIMIT ${TICKET_CONTEXT.reportsLimit}`.execute(db)).rows;
  const names = await otherNames(c, side, [...new Set(written.map((r) => r.trip_id))]);
  return present(known({
    average: count > 0 ? Math.round((Number(row!.rating_sum) / count) * 100) / 100 : undefined, count, spread,
    reviews: written.map((r) => ({ stars: r.stars, words: r.words, at: iso(r.at), tripId: r.trip_id, ...names.get(r.trip_id) })),
  }));
}

export async function personReports(c: ReadContext, t: TicketPersons, side: Side): Promise<Part> {
  const id = side === "rider" ? t.riderId : t.driverId;
  if (!id) return NONE;
  return present(await parts(c, `${side}.reports`, { reports: () => reports(c, side, id), warnings: () => warnings(c, side, id), rating: () => rating(c, side, id) }));
}
