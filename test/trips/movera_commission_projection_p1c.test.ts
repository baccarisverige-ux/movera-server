import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import type { TripRow } from "../../src/db/tripLog.js";
import { newId } from "../../src/ids.js";
import { redactProjection } from "../../src/realtime/events.js";
import { tripProjection } from "../../src/trips/projection.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertRider, insertTrip } from "../support/seed.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * v0.18.226 P1c step 2c (owner 2026-12-16, via the orchestrator: the HOME-sheet waybill and Ride completed show the Movera
 * fee the same way as the Trip details page — Movera's real commission, never net, never negative): TripProjection
 * gains the optional driver/admin field moveraCommission = max(0, fare − debtCollected − driverEarnings) on a paid end,
 * the same rule (one function, src/trips/ride/moveraCommission.ts) as GET /driver/trips/{id}/details
 * summary.moveraCommission. moveraKeepsNow keeps its meaning and value (old apps read it). Fail-before: no such field.
 */

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-16T12:00:00Z") };
let driverId = "";
let driver: Record<string, string>;
let rider: Record<string, string>;
let riderId = "";

const lines = (...l: Array<[string, number]>) => JSON.stringify(l.map(([code, amountMinor]) => ({ code, amount: { amountMinor, currency: "SEK" } })));

async function trip(status: string, set: Record<string, unknown>, entries: Array<[string, number]> = []): Promise<TripRow> {
  const id = await insertTrip(database.db, riderId, { status, driverId });
  await database.db.updateTable("trips").set({ ended_at: clock.now, accepted_at: new Date(clock.now.getTime() - 1800_000), payment_method: "cash", ...set } as never).where("trip_id", "=", id).execute();
  for (const [kind, amount] of entries) {
    await database.db.insertInto("earnings_entries").values({ entry_id: newId("ern"), driver_id: driverId, trip_id: id, kind: kind as never, currency: "SEK", amount_minor: amount, gross_minor: null, commission_minor: null, cash_minor: null, at: clock.now }).execute();
  }
  return (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow()) as unknown as TripRow;
}
const bonusTrip = () =>
  trip("completed", { payment_status: "captured", fare_minor: 10_000, fare_lines: lines(["base", 10_000], ["driver_bonus", 4_000]), driver_earnings_minor: 8_000, driver_bonus_minor: 4_000, commission_minor: -2_000, cash_collected_minor: 10_000, boarded_at: new Date(clock.now.getTime() - 600_000) }, [["trip", 8_000], ["bonus", 4_000]]);

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  driver = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
  driverId = (await call(app, "GET", "/driver/profile", driver)).json().driverId;
  rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
  riderId = (await call(app, "GET", "/rider/profile", rider)).json().riderId ?? (await insertRider(database.db));
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("P1c 2c TripProjection.moveraCommission (Movera's real commission, one fee everywhere)", () => {
  it("bonus trip (fare 100, trip earnings 80, bonus 40): 20,00 on the driver view while moveraKeepsNow stays −20,00", async () => {
    const t = await bonusTrip();
    const view = tripProjection(t, "driver", { now: clock.now });
    expect(view["moveraCommission"]).toEqual({ amountMinor: 2_000, currency: "SEK" });
    expect(view["moveraKeepsNow"]).toEqual({ amountMinor: -2_000, currency: "SEK" });
  });

  it("earlier fee 50 on a 300 trip, trip earnings 200 (+ pickup pay 15, bonus 40): 50,00", async () => {
    const t = await trip("completed", { payment_status: "captured", fare_minor: 30_000, fare_lines: lines(["base", 25_000], ["outstanding_fee", 5_000]), driver_earnings_minor: 20_000, pickup_pay_minor: 1_500, driver_bonus_minor: 4_000, commission_minor: -500, cash_collected_minor: 30_000, ended_by_command: "complete" });
    expect(tripProjection(t, "driver", { now: clock.now })["moveraCommission"]).toEqual({ amountMinor: 5_000, currency: "SEK" });
  });

  it("never negative: driver earnings above the fare → 0,00", async () => {
    const t = await trip("completed", { payment_status: "captured", fare_minor: 5_000, fare_lines: lines(["base", 5_000]), driver_earnings_minor: 6_000, commission_minor: -1_000 });
    expect(tripProjection(t, "driver", { now: clock.now })["moveraCommission"]).toEqual({ amountMinor: 0, currency: "SEK" });
  });

  it("not sent before a paid end, nor on a free cancel; never on the rider view; the admin view has it", async () => {
    const running = await trip("in_trip", { ended_at: null, fare_minor: 10_000, fare_lines: lines(["base", 10_000]), driver_earnings_minor: 8_000, commission_minor: 2_000 });
    expect(tripProjection(running, "driver", { now: clock.now })).not.toHaveProperty("moveraCommission");
    const free = await trip("cancelled_by_rider", { fare_minor: 0, fare_lines: "[]", driver_earnings_minor: 0, commission_minor: 0, ended_by_command: "cancel", cancellation: JSON.stringify({ actor: "rider", reasonCode: "plans_changed", at: clock.now.toISOString(), fee: null }) });
    expect(tripProjection(free, "driver", { now: clock.now })).not.toHaveProperty("moveraCommission");
    const t = await bonusTrip();
    expect(tripProjection(t, "rider", { now: clock.now })).not.toHaveProperty("moveraCommission");
    expect(tripProjection(t, "admin", { now: clock.now })["moveraCommission"]).toEqual({ amountMinor: 2_000, currency: "SEK" });
  });

  it("realtime: the stored (admin) event carries it to the driver's stream, never to the rider's", async () => {
    const t = await bonusTrip();
    const stored = tripProjection(t, "admin", { now: clock.now, forEvent: true });
    expect(redactProjection(stored, "driver")["moveraCommission"]).toEqual({ amountMinor: 2_000, currency: "SEK" });
    expect(redactProjection(stored, "rider")).not.toHaveProperty("moveraCommission");
  });

  it("realtime with a lost-driver payment: hidePinFromDriver changes moveraKeepsNow on the driver stream, never moveraCommission", async () => {
    const t = await bonusTrip();
    await database.db.updateTable("trips").set({ lost_driver_paid_minor: 1_500 } as never).where("trip_id", "=", t.trip_id).execute();
    const row = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", t.trip_id).executeTakeFirstOrThrow()) as unknown as TripRow;
    const stored = tripProjection(row, "admin", { now: clock.now, forEvent: true });
    const stream = redactProjection(stored, "driver");
    const got = (await call(app, "GET", `/trips/${t.trip_id}`, driver)).json();
    expect(stored["moveraKeepsNow"]).not.toEqual(stream["moveraKeepsNow"]);
    expect(stream["moveraKeepsNow"]).toEqual(got.moveraKeepsNow);
    expect(stream["moveraCommission"]).toEqual({ amountMinor: 2_000, currency: "SEK" });
    expect(stream["moveraCommission"]).toEqual(got.moveraCommission);
  });

  it("GET /trips/{id} (driver) = GET /driver/trips/{id}/details summary.moveraCommission; the rider's GET has none", async () => {
    const t = await bonusTrip();
    const got = (await call(app, "GET", `/trips/${t.trip_id}`, driver)).json();
    const details = (await call(app, "GET", `/driver/trips/${t.trip_id}/details`, driver)).json();
    expect(got.moveraCommission).toEqual({ amountMinor: 2_000, currency: "SEK" });
    expect(details.summary.moveraCommission).toEqual(got.moveraCommission);
    expect(got.moveraKeepsNow).toEqual({ amountMinor: -2_000, currency: "SEK" });
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    expect((await call(app, "GET", `/admin/trips/${t.trip_id}`, admin)).json().moveraCommission).toEqual({ amountMinor: 2_000, currency: "SEK" });
  });
});
