import { sql, type RawBuilder } from "kysely";
import { riderWallets } from "../../admin/lists.js";
import { deletionSetting } from "../../accounts/deletion.js";
import { onboardingSettings, requiredOf } from "../../drivers/onboardingSettings.js";
import { moveraBalanceOf } from "../../drivers/owes.js";
import { driverPerformance } from "../../drivers/performance.js";
import { vehicleCountry } from "../../drivers/readiness.js";
import { debtsByCurrency } from "../../riders/debt.js";
import { moderationView, riderBlocked } from "../../riders/moderation.js";
import { TERMINAL } from "../../rules/transitions.js";
import { iso, known, money, named, NONE, notReadable, parts, present, zonesFor, type Part, type ReadContext } from "./parts.js";

const DAY_MS = 86_400_000;
type Side = "rider" | "driver";
/** The ticket the reader opened and the two persons of it (contract.json#ticketContext.scope). */
export type TicketPersons = { ticketId: string; riderId: string | null; driverId: string | null };

const personColumn = (side: Side): RawBuilder<unknown> => sql.ref(side === "rider" ? "rider_id" : "driver_id");
/** The admin's zones over a table's zone_id; a row without a zone counts by its country (support_tickets). */
export function inZones(zones: string[] | null, column: string): RawBuilder<boolean> {
  return zones === null ? sql<boolean>`true` : sql<boolean>`${sql.ref(column)} = ANY(${zones})`;
}

/** What both persons have (contract TicketContextRider and TicketContextDriver). */
function shared(c: ReadContext, t: TicketPersons, side: Side, row: { id: string; rating_sum: number; rating_count: number; deletion_requested_at: Date | null; erased_at: Date | null; country: string | null }) {
  const { db } = c;
  const col = personColumn(side);
  const zones = zonesFor(c.who);
  return {
    rating: async (): Promise<Part> => (Number(row.rating_count) > 0 ? present({ average: Math.round((Number(row.rating_sum) / Number(row.rating_count)) * 100) / 100, count: Number(row.rating_count) }) : NONE),
    earlierTickets: async (): Promise<Part> => {
      const mine = zones === null ? sql<boolean>`true` : sql<boolean>`(zone_id = ANY(${zones}) OR (zone_id IS NULL AND country IN (SELECT country FROM zones WHERE zone_id = ANY(${zones}))))`;
      const r = await sql<{ n: string; last_at: Date | null }>`SELECT count(*) AS n, max(created_at) AS last_at FROM support_tickets WHERE ${col} = ${row.id} AND ticket_id <> ${t.ticketId} AND origin <> 'movera' AND ${mine}`.execute(db);
      const { n, last_at } = r.rows[0]!;
      return Number(n) > 0 ? present({ count: Number(n), lastAt: iso(last_at) }) : NONE;
    },
    blockedPairs: async (): Promise<Part> => {
      const rows = await db.selectFrom("blocked_pairs").select(["rider_id", "driver_id"]).where(side === "rider" ? "rider_id" : "driver_id", "=", row.id).where("removed_at", "is", null).execute();
      return rows.length ? present({ count: rows.length, withThisRide: rows.some((p) => p.rider_id === t.riderId && p.driver_id === t.driverId) }) : NONE;
    },
    rideNotes: async (): Promise<Part> => {
      const r = await sql<{ n: string; last_at: Date | null }>`SELECT count(*) AS n, max(n.at) AS last_at FROM admin_trip_notes n JOIN trips ON trips.trip_id = n.trip_id WHERE trips.${col} = ${row.id} AND ${inZones(zones, "trips.zone_id")}`.execute(db);
      const { n, last_at } = r.rows[0]!;
      return Number(n) > 0 ? present({ count: Number(n), lastAt: iso(last_at) }) : NONE;
    },
    deletion: async (): Promise<Part> => {
      if (!row.deletion_requested_at && !row.erased_at) return NONE;
      const asked = row.deletion_requested_at;
      const due = asked && !row.erased_at ? new Date(asked.getTime() + (await deletionSetting(db, row.country)).eraseAfterDays * DAY_MS) : null;
      return present(known({ requestedAt: iso(asked), eraseDueAt: iso(due), erasedAt: iso(row.erased_at) }));
    },
  };
}

/** Rides by how they ended (contract.json#ticketContext.counts). */
async function rideCounts({ db }: ReadContext, side: Side, id: string) {
  const r = await sql<{ done: string; ended: string; by_rider: string; no_show: string }>`SELECT count(*) FILTER (WHERE status = 'completed') AS done, count(*) FILTER (WHERE status = ANY(${[...TERMINAL]})) AS ended,
    count(*) FILTER (WHERE status = 'cancelled_by_rider') AS by_rider, count(*) FILTER (WHERE status = 'no_show') AS no_show FROM trips WHERE ${personColumn(side)} = ${id}`.execute(db);
  const n = r.rows[0]!;
  return { done: Number(n.done), ended: Number(n.ended), byRider: Number(n.by_rider), noShow: Number(n.no_show) };
}

export async function riderContext(c: ReadContext, t: TicketPersons): Promise<Part> {
  if (!t.riderId) return NONE;
  const id = t.riderId;
  const { db, now } = c;
  const row = await db.selectFrom("riders").select(["rider_id", "first_name", "erased_at", "status", "language", "rating_sum", "rating_count", "created_at", "deletion_requested_at",
    "moderation_level", "moderation_reason", "moderation_until", "moderation_set_at"]).where("rider_id", "=", id).executeTakeFirst();
  if (!row) return NONE;
  const both = shared(c, t, "rider", { ...row, id, country: null });
  const rides = await rideCounts(c, "rider", id);
  const latest = await db.selectFrom("trips").select(["created_at", "payment_method"]).where("rider_id", "=", id).orderBy("created_at", "desc").limit(1).executeTakeFirst();
  const facts = await parts(c, "rider", {
    account: async () => {
      const m = moderationView(row);
      const over = m.level === "paused" && !riderBlocked(row, now);
      const level = m.level === "none" || over ? (riderBlocked(row, now) ? "blocked" : "active") : m.level;
      return present(known({ level, ...(level === m.level ? { reason: m.reason, until: m.until, since: m.setAt } : {}) }));
    },
    unpaid: async () => {
      const debts = await debtsByCurrency(db, id);
      return debts.length ? present({ amounts: debts.map((d) => money(d.amountMinor, d.currency)) }) : NONE;
    },
    credit: async () => {
      const held = ((await riderWallets(db, [id])).get(id)?.balances ?? []).filter((b) => b.amountMinor > 0);
      return held.length ? present({ amounts: held }) : NONE;
    },
    // Kinds only: that a card is saved, never its brand or digits.
    payment: async () => {
      const card = await db.selectFrom("rider_cards").select("rider_id").where("rider_id", "=", id).where("removed_at", "is", null).limit(1).executeTakeFirst();
      return present(known({ savedCard: card !== undefined, lastUsed: latest?.payment_method }));
    },
    cancellations: async () => (rides.ended === 0 ? NONE : present({ cancelled: rides.byRider, noShows: rides.noShow, cancelPct: Math.round((rides.byRider / rides.ended) * 100) })),
    rating: both.rating, earlierTickets: both.earlierTickets, blockedPairs: both.blockedPairs, rideNotes: both.rideNotes, deletion: both.deletion,
  });
  return present(known({ riderId: id, ...named(row), memberSince: iso(row.created_at), rides: rides.done, language: row.language, lastRideAt: iso(latest?.created_at), ...facts }));
}

export async function driverContext(c: ReadContext, t: TicketPersons): Promise<Part> {
  if (!t.driverId) return NONE;
  const id = t.driverId;
  const { db, now } = c;
  const row = await db.selectFrom("drivers").select(["driver_id", "first_name", "erased_at", "account_status", "account_type", "online_status", "went_offline_at", "zone_ids", "vehicle_id", "fleet_id", "country",
    "rating_sum", "rating_count", "created_at", "deletion_requested_at"]).where("driver_id", "=", id).executeTakeFirst();
  if (!row) return NONE;
  const both = shared(c, t, "driver", { ...row, id });
  const rides = await rideCounts(c, "driver", id);
  const seen = await db.selectFrom("driver_locations").select("received_at").where("driver_id", "=", id).executeTakeFirst();
  const performance = await driverPerformance(db, id, now);
  const cancels = Number((await db.selectFrom("driver_cancels").select((eb) => eb.fn.countAll<string>().as("n")).where("driver_id", "=", id).executeTakeFirstOrThrow()).n);
  const lastSeen = [seen?.received_at, row.went_offline_at].filter((d): d is Date => d instanceof Date).sort((a, b) => b.getTime() - a.getTime())[0];
  const facts = await parts(c, "driver", {
    // The present state, and the staff's note of the change that gave it (kept in the audit log only).
    account: async () => {
      const change = await db.selectFrom("admin_audit").select(["at", "detail"]).where("target_type", "=", "driver").where("target_id", "=", id).where("action", "=", "driver.status").orderBy("at", "desc").limit(1).executeTakeFirst();
      const d = change?.detail as { to?: string; note?: string } | undefined;
      return present(known({ status: row.account_status, ...(change && d?.to === row.account_status ? { since: iso(change.at), note: d.note || undefined } : {}) }));
    },
    car: async () => {
      const v = row.vehicle_id ? await db.selectFrom("vehicles").select(["plate", "make", "model", "color", "year", "category_ids"]).where("vehicle_id", "=", row.vehicle_id).executeTakeFirst() : undefined;
      return v ? present({ plate: v.plate, make: v.make, model: v.model, color: v.color, year: v.year, categoryIds: v.category_ids }) : NONE;
    },
    company: async () => {
      const f = row.fleet_id ? await db.selectFrom("fleets").select(["name", "owner_driver_id"]).where("fleet_id", "=", row.fleet_id).executeTakeFirst() : undefined;
      return f ? present({ name: f.name, role: f.owner_driver_id === id ? "owner" : "member" }) : NONE;
    },
    papers: () => papers(c, row),
    balance: async () => {
      if (!(c.who.perms ?? []).includes("finance.read")) return notReadable("no_right");
      const zone = row.zone_ids[0] ? await db.selectFrom("zones").select("currency").where("zone_id", "=", row.zone_ids[0]).executeTakeFirst() : undefined;
      if (!zone) return notReadable("not_kept");
      const b = await moveraBalanceOf(db, id, zone.currency);
      return present({ moveraOwes: b.moveraOwesYou, owesMovera: b.owedToMovera });
    },
    cancellations: async () => (rides.ended === 0 && cancels === 0 ? NONE : present({ cancelled: cancels, noShows: rides.noShow })),
    rating: both.rating, earlierTickets: both.earlierTickets, blockedPairs: both.blockedPairs, rideNotes: both.rideNotes, deletion: both.deletion,
  });
  return present(known({
    driverId: id, ...named(row), memberSince: iso(row.created_at), rides: rides.done, online: row.online_status === "online" || row.online_status === "on_trip", lastSeenAt: iso(lastSeen),
    zoneIds: row.zone_ids, acceptancePct: performance.acceptancePct, cancellationPct: performance.cancellationPct, ...facts,
  }));
}

/** State and end date of each paper the country asks for (the person's, a company owner's, the car's). No file, no number. */
async function papers({ db, now }: ReadContext, row: { driver_id: string; country: string | null; account_type: string | null; vehicle_id: string | null }): Promise<Part> {
  const own = await onboardingSettings(db, row.country);
  const wanted = row.country ? [...requiredOf(own, "driver"), ...(row.account_type === "fleet" ? requiredOf(own, "fleet") : [])].map((type) => ({ type, kind: "driver" as const, ownerId: row.driver_id, warnDays: Math.max(0, ...own.expiry.warnDays) })) : [];
  const car = row.vehicle_id ? await db.selectFrom("vehicles").select(["vehicle_id", "fleet_id", "driver_id"]).where("vehicle_id", "=", row.vehicle_id).executeTakeFirst() : undefined;
  const country = car ? await vehicleCountry(db, car) : null;
  const carPapers = car && country ? await onboardingSettings(db, country) : undefined;
  const all = [...wanted, ...(car && carPapers ? requiredOf(carPapers, "vehicle").map((type) => ({ type, kind: "vehicle" as const, ownerId: car.vehicle_id, warnDays: carPapers.vehicles.warnDays })) : [])];
  if (all.length === 0) return NONE;
  const rows = await db.selectFrom("documents").select(["owner_kind", "owner_id", "type", "status", "expires_at"]).where("owner_id", "in", [...new Set(all.map((x) => x.ownerId))]).execute();
  const read = all.map((x) => {
    const d = rows.find((r) => r.owner_kind === x.kind && r.owner_id === x.ownerId && r.type === x.type);
    const over = d?.status === "approved" && d.expires_at !== null && d.expires_at <= now;
    return { type: x.type, status: over ? "expired" : (d?.status ?? "missing"), expires: d?.expires_at ?? null, warnDays: x.warnDays };
  });
  const soon = read.filter((x) => x.status === "approved" && x.expires && x.expires.getTime() - now.getTime() <= x.warnDays * DAY_MS).map((x) => x.expires!).sort((a, b) => a.getTime() - b.getTime())[0];
  const summary = read.some((x) => ["missing", "rejected", "expired"].includes(x.status)) ? "missing" : read.some((x) => x.status === "in_review") ? "in_review" : soon ? "ends_soon" : "all_valid";
  const day = (d: Date | null | undefined) => d?.toISOString().slice(0, 10);
  return present(known({ summary, endsOn: summary === "ends_soon" ? day(soon) : undefined, items: read.map((x) => known({ type: x.type, status: x.status, expiresOn: day(x.expires) })) }));
}
