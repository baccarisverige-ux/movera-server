import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { cacheLiveDocuments } from "../../src/config/service.js";
import { dispatchHandlers } from "../../src/dispatch/runtime.js";
import { seedDriver } from "../../src/drivers/service.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { headsToward } from "../../src/reservations/plan.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, NORRMALM, SODERMALM, signIn, testWorld } from "../support/world.js";

/**
 * W1-12 (contract v0.18.289, contract.json#bookLater.driver.towardPickup): close to the pickup of a booked ride he holds, a
 * driver is a candidate only for rides whose drop-off leads toward that pickup, with the driver app's own formula.
 */
let database: TestDatabase;
let app: FastifyInstance;
let worker: TimerWorker;
const clock = { now: new Date("2026-10-24T12:00:00Z") };
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));
const min = (n: number) => new Date(clock.now.getTime() + n * 60_000);
/** The driver stands in the north of the centre; the live ride goes south, to SODERMALM. */
const HERE = { lat: 59.3335, lng: 18.0655 };
const SOUTH = { lat: 59.3, lng: 18.07 };
const NORTH = { lat: 59.4, lng: 18.06 };
let driver: { id: string; headers: Record<string, string> };
let rider: Record<string, string>;

const publish = async (doc: "driver_app_config" | "dispatch", document: unknown) => {
  await database.db.insertInto("config_live").values({ doc, zone_id: "Z001", version: 1, document: JSON.stringify(document), published_at: clock.now, published_by: null })
    .onConflict((c) => c.columns(["doc", "zone_id"]).doUpdateSet({ document: JSON.stringify(document) })).execute();
};
const reservations = (own: Record<string, unknown>) => {
  const doc = sample("driver_app_config");
  return publish("driver_app_config", { ...doc, reservations: { ...(doc.reservations ?? {}), towardPickup: true, towardPickupBeforeMin: 60, ...own } });
};
const book = async () => {
  const quote = (await call(app, "POST", "/quotes", rider, { pickup: NORRMALM, dropoff: SODERMALM, stops: [], categoryIds: ["economy"] })).json().quotes[0];
  const made = await call(app, "POST", "/trips", rider, { quoteId: quote.quoteId, categoryId: "economy", pickup: NORRMALM, dropoff: SODERMALM, stops: [], kind: "live", paymentMethod: "cash" });
  expect(made.statusCode, made.body).toBeLessThan(300);
  return made.json().tripId as string;
};
/** A booked ride the driver holds: pickup at `place` in `inMin` minutes. */
const hold = async (place: { lat: number; lng: number }, inMin: number, own: { duration_seconds?: number } = {}) => {
  const tripId = await book();
  await database.db.updateTable("trips").set({ kind: "scheduled", status: "accepted", driver_id: driver.id, scheduled_at: min(inMin), pickup: JSON.stringify({ ...NORRMALM, ...place }), reservation: JSON.stringify({ mode: "list", held: true, dispatchAt: min(inMin - 15).toISOString() }), ...own }).where("trip_id", "=", tripId).execute();
  await database.db.deleteFrom("timers").execute();
};
/** A booked trip of 10 minutes: 30 minutes after its pickup time the overlap rule (trip + spareMin) is over, only the direction could count. */
const SHORT = { duration_seconds: 600 };
/** A live ride to the south is searched: the kinds of offer the driver got for it. */
const offered = async () => {
  const tripId = await book();
  await worker.runDue();
  return (await database.db.selectFrom("offers").select("kind").where("trip_id", "=", tripId).where("driver_id", "=", driver.id).execute()).map((o) => o.kind);
};

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  worker = new TimerWorker(database.db, { handlers: dispatchHandlers, logger: { warn: () => undefined, error: (d, m) => console.error(m, d) }, clock: () => clock.now });
  const made = await database.db.transaction().execute((trx) =>
    seedDriver(trx, { phone: TEST_PHONES[1]!, firstName: "Driver A", make: "Volvo", model: "V60", year: 2021, color: "Black", plate: "TBP001", categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now));
  driver = { id: made.driverId, headers: {} };
});
afterAll(async () => {
  cacheLiveDocuments(0);
  await app.close();
  await database.drop();
});
beforeEach(async () => {
  clock.now = new Date(clock.now.getTime() + 3 * 3600_000);
  await publish("dispatch", sample("dispatch_document"));
  await reservations({});
  rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
  driver.headers = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
  await database.db.updateTable("drivers").set({ online_status: "online", last_free_at: clock.now }).where("driver_id", "=", driver.id).execute();
  await call(app, "POST", "/driver/location", driver.headers, { fixes: [{ ...HERE, accuracy: 5, measuredAt: clock.now.toISOString() }] });
  await database.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_admin", "cancelled_by_rider", "expired"]).execute();
  await database.db.deleteFrom("timers").execute();
  await database.db.deleteFrom("offers").execute();
});

describe("W1-12: toward the booked pickup", () => {
  it("booked ride in 40 minutes, window 60, the drop-off leads away: not a candidate (Exclusive)", async () => {
    await hold(NORTH, 40);
    expect(await offered()).toEqual([]);
  });

  for (const [name, place, got] of [["leads away: not a candidate", NORTH, []], ["leads toward it: offered", SOUTH, ["radar"]]] as const) {
    it(`Radar, ${name}`, async () => {
      const doc = sample("dispatch_document");
      await publish("dispatch", { ...doc, start: { ...doc.start, mode: "radar" }, radar: { ...doc.radar, on: true } });
      await hold(place, 40);
      expect(await offered()).toEqual(got);
    });
  }

  it("the contract's defaults hold when the zone's document says nothing (on, 60 minutes)", async () => {
    await reservations({ towardPickup: undefined, towardPickupBeforeMin: undefined });
    await hold(NORTH, 40);
    expect(await offered()).toEqual([]);
  });

  it("the zone's own minutes count: 120", async () => {
    await reservations({ towardPickupBeforeMin: 120 });
    await hold(NORTH, 100);
    expect(await offered()).toEqual([]);
  });

  it("his next booked ride counts, not a later one in the window", async () => {
    await reservations({ towardPickupBeforeMin: 240 });
    await hold(NORTH, 150);
    await hold(SOUTH, 50);
    expect(await offered()).toEqual(["exclusive"]);
  });

  it("the drop-off leads toward it: offered", async () => {
    await hold(SOUTH, 40);
    expect(await offered()).toEqual(["exclusive"]);
  });

  it("the switch is off: offered", async () => {
    await reservations({ towardPickup: false });
    await hold(NORTH, 40);
    expect(await offered()).toEqual(["exclusive"]);
  });

  it("outside the window (90 minutes): offered", async () => {
    await hold(NORTH, 90);
    expect(await offered()).toEqual(["exclusive"]);
  });

  it("30 minutes past its pickup time and still accepted: it holds no ride back any more, as in the driver app", async () => {
    await hold(NORTH, -30, SHORT);
    expect(await offered()).toEqual(["exclusive"]);
  });

  it("a booked ride past its pickup time does not hide the next one: that one counts", async () => {
    await hold(SOUTH, -30, SHORT);
    await hold(NORTH, 40);
    expect(await offered()).toEqual([]);
  });

  it("no booked ride: offered", async () => {
    expect(await offered()).toEqual(["exclusive"]);
  });

  it("an admin sends the ride to him by hand: he gets it", async () => {
    await database.db.insertInto("dispatch_controls").values({ zone_id: "Z001", paused: true, mode: null, by: null, at: clock.now, version: 1 }).onConflict((c) => c.column("zone_id").doUpdateSet({ paused: true })).execute();
    try {
      await hold(NORTH, 40);
      const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
      const tripId = await book();
      const trip = (await call(app, "GET", `/admin/trips/${tripId}`, admin)).json();
      const res = await call(app, "POST", `/admin/trips/${tripId}/assign`, admin, { expectedVersion: trip.version ?? trip.trip?.version, driverId: driver.id });
      expect(res.statusCode, res.body).toBeLessThan(300);
      expect((await database.db.selectFrom("offers").select("driver_id").where("trip_id", "=", tripId).execute()).map((o) => o.driver_id)).toEqual([driver.id]);
    } finally {
      await database.db.updateTable("dispatch_controls").set({ paused: false }).where("zone_id", "=", "Z001").execute();
    }
  });
});

describe("W1-12: headsToward, the driver app's formula (SmartGap.headsToward)", () => {
  const from = { lat: 59.33, lng: 18.06 };
  /** `r` degrees of latitude away, `deg` compass degrees from north, on the flat map around `from`. */
  const at = (deg: number, r = 0.05) => ({ lat: from.lat + r * Math.cos((deg * Math.PI) / 180), lng: from.lng + (r * Math.sin((deg * Math.PI) / 180)) / Math.cos((from.lat * Math.PI) / 180) });
  for (const [deg, yes] of [[0, true], [45, true], [63, true], [64, false], [90, false], [180, false], [297, true], [296, false]] as const) {
    it(`${deg} degrees beside the way to the pickup: ${yes}`, () => {
      expect(headsToward(from, at(deg), at(0, 0.1))).toBe(yes);
      expect(headsToward(from, at(deg, 0.001), at(0, 0.1)), "the distance does not count").toBe(yes);
    });
  }
  it("no direction (he stands at the pickup, or the drop-off is where he is): true", () => {
    expect(headsToward(from, at(180), from)).toBe(true);
    expect(headsToward(from, from, at(0))).toBe(true);
  });
});
