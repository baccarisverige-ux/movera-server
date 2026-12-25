import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { zoneDriverFacts } from "../../src/dispatch/driverFacts.js";
import type { DispatchDoc } from "../../src/dispatch/engine.js";
import { candidatesFor } from "../../src/dispatch/runtime/candidates.js";
import { driverPerformance, scoreInputs } from "../../src/drivers/performance.js";
import { seedDriver } from "../../src/drivers/service.js";
import { newId } from "../../src/ids.js";
import { driverCancel } from "../../src/trips/ride/cancel.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertRider, insertTrip } from "../support/seed.js";
import { NORRMALM, SODERMALM, testWorld } from "../support/world.js";

/**
 * v0.18.290 (W1-15, contract.json#driverHome.performance): the cancellation % compares the driver's cancels with EVERY ride
 * he confirmed in the window, however he got it (Radar, Exclusive, assigned, next trip, a booked ride from the list). The
 * driver, the admin and dispatch use the same number. Acceptance stays as it was (Exclusive and assigned offers only).
 */

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-11-11T12:00:00Z") };
const doc = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/dispatch_document.json`, "utf8")) as DispatchDoc;
let riderId = "";
let n = 0;
const DAY = 24 * 3600_000;
const ago = (days: number) => new Date(clock.now.getTime() - days * DAY);

/** A free, online driver near the pickup: the admin's facts and a dispatch round both see him. */
async function driver(): Promise<string> {
  const i = ++n;
  const made = await database.db.transaction().execute((trx) =>
    seedDriver(trx, { phone: `+46701740${String(700 + i)}`, firstName: `Rate ${i}`, make: "Volvo", model: "V60", year: 2021, color: "Black", plate: `RAT${String(i).padStart(3, "0")}`, categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now));
  await database.db.updateTable("drivers").set({ online_status: "online", online_since: clock.now, last_free_at: clock.now }).where("driver_id", "=", made.driverId).execute();
  const at = { lat: 59.3335, lng: 18.0655, accuracy: 5, measured_at: clock.now, received_at: clock.now };
  await database.db.insertInto("driver_locations").values({ driver_id: made.driverId, ...at }).onConflict((c) => c.column("driver_id").doUpdateSet(at)).execute();
  return made.driverId;
}
type Kind = "radar" | "exclusive" | "assigned" | "next_trip" | "reservation";
async function offers(driverId: string, count: number, kind: Kind, status: "claimed" | "declined" = "claimed", days = 1, tripId?: string) {
  // As the accept of an offer writes it (dispatch/runtime/answers.ts).
  if (tripId) await database.db.updateTable("trips").set({ accept_pickup_meters: 500 }).where("trip_id", "=", tripId).execute();
  for (let i = 0; i < count; i += 1) {
    await database.db.insertInto("offers").values({
      offer_id: newId("ofr"), trip_id: tripId ?? (await insertTrip(database.db, riderId, { status: "completed" })), driver_id: driverId, kind, status, round: 1, group_id: null, reason_code: null, currency: "SEK",
      fare_minor: 10_000, driver_earnings_minor: 8_000, pickup_meters: 500, pickup_eta_seconds: 120, sent_at: ago(days), expires_at: ago(days), answered_at: ago(days), decline_reason: null,
    }).execute();
  }
}
async function cancels(driverId: string, count: number, days = 1) {
  for (let i = 0; i < count; i += 1) await cancelOf(driverId, await insertTrip(database.db, riderId, { status: "cancelled_by_driver" }), "driver_to_pickup", days);
}
const cancelOf = (driverId: string, tripId: string, from: string, days = 1) =>
  database.db.insertInto("driver_cancels").values({ trip_id: tripId, driver_id: driverId, at: ago(days), from_status: from, reason_code: "other", note: null }).execute();
/** A booked ride he took from the list (no offer): his now, or given back. */
async function booked(driverId: string, o: { held: boolean; days?: number }) {
  const tripId = await insertTrip(database.db, riderId, { kind: "scheduled", status: o.held ? "completed" : "requested", driverId: o.held ? driverId : null });
  await database.db.updateTable("trips").set({ scheduled_at: clock.now, accepted_at: o.held ? ago(o.days ?? 1) : null, ...(o.held ? { ended_at: ago(o.days ?? 1) } : {}), updated_at: ago(o.days ?? 1) }).where("trip_id", "=", tripId).execute();
  if (!o.held) await cancelOf(driverId, tripId, "accepted", o.days);
  return tripId;
}
/** The rate in the three places: the driver (and admin person page), the admin's dispatch facts, the dispatch score. */
async function rates(driverId: string) {
  const p = await driverPerformance(database.db, driverId, clock.now);
  const fact = (await zoneDriverFacts(database.db, "Z001", clock.now)).items.find((x) => x.driverId === driverId)!;
  const tripId = await insertTrip(database.db, riderId, { status: "completed" });
  await database.db.updateTable("trips").set({ zone_id: "Z001", category_id: "economy", pickup: JSON.stringify(NORRMALM), dropoff: JSON.stringify(SODERMALM), distance_meters: 3000 }).where("trip_id", "=", tripId).execute();
  const trip = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow()) as unknown as Parameters<typeof candidatesFor>[1];
  const pool = await database.db.transaction().execute((trx) => candidatesFor(trx, trip, doc, clock.now));
  const c = pool.candidates.find((x) => x.driverId === driverId)!;
  expect(c.cancelPct).toBe(scoreInputs(p).cancelPct);
  expect(c.acceptancePct).toBe(scoreInputs(p).acceptancePct);
  expect([fact.cancelPct, fact.acceptancePct]).toEqual([p.cancellationPct, p.acceptancePct]);
  return { p, dispatch: c.cancelPct };
}

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  riderId = await insertRider(database.db);
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("v0.18.290 the cancellation % counts every ride he confirmed", () => {
  it("40 Radar rides, 2 Exclusive, 2 cancels: 2 of 42 for the driver, the admin and dispatch (was 100 % in dispatch)", async () => {
    const d = await driver();
    await offers(d, 40, "radar");
    await offers(d, 2, "exclusive");
    await cancels(d, 2);
    const { p, dispatch } = await rates(d);
    expect(dispatch).toBeCloseTo(4.76, 2);
    expect(p).toMatchObject({ ridesConfirmed: 42, offersAccepted: 2, offersAnswerable: 2, tripsCancelled: 2, cancellationPct: 5, acceptancePct: null });
  });

  it("every kind of offer he took counts; a declined Radar offer and one older than 30 days do not; acceptance is unchanged", async () => {
    const d = await driver();
    await offers(d, 3, "radar");
    await offers(d, 2, "assigned");
    await offers(d, 4, "exclusive");
    await offers(d, 1, "next_trip");
    await offers(d, 1, "reservation");
    await offers(d, 5, "radar", "declined");
    await offers(d, 9, "radar", "claimed", 31);
    await offers(d, 6, "exclusive", "declined");
    await cancels(d, 1);
    const { p } = await rates(d);
    expect(p).toMatchObject({ ridesConfirmed: 11, offersAnswerable: 12, offersAccepted: 6, acceptancePct: 50, cancellationPct: 9 });
  });

  it("booked rides from the list count: those he has or drove, and those he gave back; one that came as an offer counts once", async () => {
    const d = await driver();
    for (let i = 0; i < 9; i += 1) await booked(d, { held: true });
    await booked(d, { held: false });
    await booked(d, { held: true, days: 31 });
    await offers(d, 1, "reservation", "claimed", 1, await booked(d, { held: true }));
    await offers(d, 1, "radar", "claimed", 1, await booked(d, { held: false }));
    const { p, dispatch } = await rates(d);
    expect(p).toMatchObject({ ridesConfirmed: 12, tripsCancelled: 2, cancellationPct: 17 });
    expect(dispatch).toBeCloseTo(16.67, 2);
  });

  it("a booked ride he ended with the rider on board is one ride, not two", async () => {
    const d = await driver();
    await cancelOf(d, await booked(d, { held: true }), "in_trip");
    expect((await rates(d)).p).toMatchObject({ ridesConfirmed: 1, tripsCancelled: 1 });
  });

  it.each(["accepted", "driver_to_pickup", "arrived"])("a booked ride from the list that he cancels while %s is in the base exactly once (the server's own cancel)", async (status) => {
    const d = await driver();
    const tripId = await insertTrip(database.db, riderId, { kind: "scheduled", status, driverId: d });
    await database.db.updateTable("trips").set({ zone_id: "Z001", category_id: "economy", scheduled_at: new Date(clock.now.getTime() + DAY), accepted_at: ago(2), updated_at: ago(2) }).where("trip_id", "=", tripId).execute();
    expect(await driverPerformance(database.db, d, clock.now)).toMatchObject({ ridesConfirmed: 1, tripsCancelled: 0 });
    const { version } = await database.db.selectFrom("trips").select("version").where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    await database.db.transaction().execute((trx) => driverCancel(trx, d, tripId, { expectedVersion: Number(version), reasonCode: "rider_requested_cancel" }, clock.now));
    const after = await database.db.selectFrom("trips").select(["driver_id", "accepted_at"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect(after).toEqual({ driver_id: null, accepted_at: null });
    expect(await driverPerformance(database.db, d, clock.now)).toMatchObject({ ridesConfirmed: 1, tripsCancelled: 1 });
  });

  it.each(["accepted", "driver_to_pickup", "arrived"])("... also when the trip row still carries him after the cancel (%s)", async (from) => {
    const d = await driver();
    const tripId = await booked(d, { held: true, days: 2 });
    await cancelOf(d, tripId, from, 1);
    expect((await rates(d)).p).toMatchObject({ ridesConfirmed: 1, tripsCancelled: 1 });
  });

  it("each time he confirms counts: taken, given back and taken again is two confirmed and one cancel", async () => {
    const d = await driver();
    const again = await booked(d, { held: true, days: 1 });
    await cancelOf(d, again, "accepted", 3);
    expect((await rates(d)).p).toMatchObject({ ridesConfirmed: 2, tripsCancelled: 1 });
    // The second time through an offer: the list one he gave back and the offer he took.
    const e = await driver();
    const offered = await booked(e, { held: true, days: 1 });
    await cancelOf(e, offered, "accepted", 3);
    await offers(e, 1, "assigned", "claimed", 1, offered);
    expect((await rates(e)).p).toMatchObject({ ridesConfirmed: 2, tripsCancelled: 1 });
  });

  it("under 10 confirmed rides the apps show nothing; with none dispatch uses its default", async () => {
    const d = await driver();
    await offers(d, 9, "radar");
    await cancels(d, 1);
    expect((await rates(d)).p).toMatchObject({ ridesConfirmed: 9, cancellationPct: null });
    expect((await rates(await driver())).dispatch).toBeUndefined();
  });
});
