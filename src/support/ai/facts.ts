import type { Executor } from "../../db/db.js";
import type { TripRow } from "../../db/tripLog.js";
import { moneyText, type MoneyLike } from "../../rules/money.js";
import { cleaningClaim, driven, refunds, routeChanges } from "../context/ride.js";
import type { Fact } from "./client.js";
import type { Hidden } from "./sent.js";

/**
 * Contract 0.18.323 (contract.json#supportDesk.aiFirst.facts): the fixed list of what the AI is told about the ride of the
 * ticket. Every id of the list is there each time; what the server does not know is "not known", so the AI cannot fill it
 * in. Never the other person, a place, a phone, a card, the wallet, a safety case, a private note or a review.
 */
export const NOT_KNOWN = "not known";
const NO_RIDE: { facts: Fact[]; hide: Hidden } = { facts: [], hide: { places: [], names: [] } };
type Who = { actor: "rider" | "driver"; subjectId: string };
type Change = { status: string; askedAt: string; total?: MoneyLike; difference?: MoneyLike; pickup?: { address?: string }; dropoff?: { address?: string }; stops?: { address?: string }[] };
type Item = Record<string, unknown>;

const items = (part: { state: string } & Item): Item[] => (part.state === "present" ? (part["items"] as Item[]) : []);
/** Only the kind of paying, never which card. */
const PAYING: Record<string, string> = { cash: "in the car, to the driver", wallet: "Movera wallet" };
const LINES_NOT_SHOWN = new Set(["pickup_pay", "driver_bonus", "commission"]);

function changeText(c: Change, at: (d: Date) => string): string {
  const asked = `asked ${at(new Date(c.askedAt))}, ${c.status}`;
  if (c.status !== "accepted" || !c.total || !c.difference) return asked;
  const before = { amountMinor: c.total.amountMinor - c.difference.amountMinor, currency: c.total.currency };
  return `${asked}, price before ${moneyText(before)}, price after ${moneyText(c.total)}, difference ${moneyText(c.difference)}`;
}

/** The facts of the ticket's ride, and what of it is hidden in his own words. Only for the rider or driver whose ride it is. */
export async function rideFacts(ex: Executor, who: Who, tripId: string | null, now: Date): Promise<{ facts: Fact[]; hide: Hidden }> {
  if (tripId === null) return NO_RIDE;
  const trip = (await ex.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirst()) as TripRow | undefined;
  if (!trip || (who.actor === "rider" ? trip.rider_id : trip.driver_id) !== who.subjectId) return NO_RIDE;
  const zone = await ex.selectFrom("zones").select("time_zone").where("zone_id", "=", trip.zone_id).executeTakeFirst();
  const category = await ex.selectFrom("categories").select("label").where("category_id", "=", trip.category_id).executeTakeFirst();
  const clock = new Intl.DateTimeFormat("sv-SE", { timeZone: zone?.time_zone ?? "UTC", dateStyle: "short", timeStyle: "short" });
  const at = (d: Date | null | undefined) => (d ? clock.format(d) : NOT_KNOWN);
  const money = (minor: string | number | null | undefined) => (minor === null || minor === undefined ? NOT_KNOWN : moneyText({ amountMinor: Number(minor), currency: trip.currency }));
  const started = trip.boarded_at ?? trip.started_at;
  const changes = items(await routeChanges({ db: ex }, trip)) as unknown as Change[];
  const went = await driven({ db: ex, now }, trip);
  const lines = ((trip.fare_lines ?? []) as { code: string; amount: MoneyLike }[]).filter((l) => !LINES_NOT_SHOWN.has(l.code));
  const facts: Record<string, string> = {
    ride_state: trip.status.replaceAll("_", " "),
    ride_ordered: at(trip.created_at),
    ride_booked_for: trip.kind === "scheduled" ? at(trip.scheduled_at) : "at once, not booked for later",
    ride_started: at(started),
    ride_ended: at(trip.ended_at),
    ride_minutes: started && trip.ended_at ? String(Math.round((trip.ended_at.getTime() - started.getTime()) / 60_000)) : NOT_KNOWN,
    ride_km: typeof went["km"] === "number" ? String(went["km"]) : NOT_KNOWN,
    ride_category: category?.label ?? NOT_KNOWN,
    price_now: money(trip.fare_minor),
    price_when_booked: money(trip.booked_fare_minor),
    price_parts: lines.map((l) => `${l.code.replaceAll("_", " ")} ${moneyText(l.amount)}`).join("; ") || NOT_KNOWN,
    paying: PAYING[trip.payment_method] ?? "in the app",
    route_changed: changes.length === 0 ? "no, neither the address nor a stop was changed after booking" : `yes, ${changes.length} time(s): ${changes.map((c) => changeText(c, at)).join("; ")}`,
  };
  // The rider's own money and claim: the driver is not told of it.
  if (who.actor === "rider") {
    const back = items(await refunds({ db: ex }, tripId)) as { amount: MoneyLike; status: string; at: string }[];
    facts["refunds"] = back.map((r) => `${moneyText(r.amount)}, ${r.status}, ${at(new Date(r.at))}`).join("; ") || "none";
  }
  const claim = await cleaningClaim({ db: ex }, tripId);
  // The rider hears of a claim only once support approved one (cleaning_claims.first_approved_at).
  const shown = claim.state === "present" && (who.actor === "driver" || (await ex.selectFrom("cleaning_claims").select("first_approved_at").where("trip_id", "=", tripId).executeTakeFirst())?.first_approved_at != null);
  facts["cleaning_fee"] = shown ? [String(claim["claimState"]).replaceAll("_", " "), claim["approvedAmount"] ? moneyText(claim["approvedAmount"] as MoneyLike) : null].filter(Boolean).join(", ") : "none";
  return { facts: Object.entries(facts).map(([id, value]) => ({ id, value })), hide: { places: placesOf(trip, changes), names: await namesOf(ex, trip) } };
}

function placesOf(trip: TripRow, changes: readonly Change[]): string[] {
  const own = [trip.pickup, trip.dropoff, ...((trip.stops ?? []) as unknown[])] as ({ address?: string } | null)[];
  return [...own, ...changes.flatMap((c) => [c.pickup, c.dropoff, ...(c.stops ?? [])])].flatMap((p) => (p?.address ? [p.address] : []));
}
/** Both persons of the ride and a guest. */
async function namesOf(ex: Executor, trip: TripRow): Promise<string[]> {
  const rider = await ex.selectFrom("riders").select("first_name").where("rider_id", "=", trip.rider_id).executeTakeFirst();
  const driver = trip.driver_id ? await ex.selectFrom("drivers").select("first_name").where("driver_id", "=", trip.driver_id).executeTakeFirst() : undefined;
  return [rider?.first_name, driver?.first_name, ...(trip.guest_name ?? "").split(/\s+/)].filter((n): n is string => Boolean(n?.trim()));
}
