import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import type { DispatchDoc } from "../../src/dispatch/engine.js";
import { candidatesFor } from "../../src/dispatch/runtime/candidates.js";
import { seedDriver } from "../../src/drivers/service.js";
import { insertRider, insertTrip } from "../support/seed.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { NORRMALM, SODERMALM, testWorld } from "../support/world.js";

/**
 * Contract v0.18.206 (contract.json#categoryRulesAny.unknownCategory.stored, "dispatch matches ids only"): a trip of a
 * custom catalog category is offered only to a driver who holds it AND whose car holds it.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-07T12:00:00Z") };
const doc = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/dispatch_document.json`, "utf8")) as DispatchDoc;
const NEAR = { lat: 59.3335, lng: 18.0655 };
const who: Record<string, string> = {};

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  await database.db.insertInto("categories").values({ category_id: "airport_van", label: "Airport van", line: JSON.stringify({ sv: "", fr: "", en: "" }), seats: 8, built_in: false, sort: 50, archived_at: null, archived_by: null, archive_reason: null, updated_at: clock.now }).execute();
  await database.db.insertInto("config_live").values({ doc: "dispatch", zone_id: "Z001", version: 1, document: JSON.stringify(doc), published_at: clock.now, published_by: null }).execute();
  // [name, driver's categories, car's categories]
  const cases: Array<[string, string[], string[]]> = [
    ["both", ["economy", "airport_van"], ["economy", "airport_van"]],
    ["driverOnly", ["economy", "airport_van"], ["economy"]],
    ["carOnly", ["economy"], ["economy", "airport_van"]],
    ["neither", ["economy"], ["economy"]],
  ];
  for (const [i, [name, mine, car]] of cases.entries()) {
    const made = await database.db.transaction().execute((trx) =>
      seedDriver(trx, { phone: `+467099801${String(i).padStart(2, "0")}`, firstName: name, make: "Volvo", model: "V60", year: 2021, color: "Black", plate: `VAN${String(i).padStart(3, "0")}`, categoryIds: car, zoneIds: ["Z001"] }, clock.now),
    );
    who[name] = made.driverId;
    await database.db.updateTable("drivers").set({ online_status: "online", last_free_at: clock.now, category_ids: mine }).where("driver_id", "=", made.driverId).execute();
    await database.db.insertInto("driver_locations").values({ driver_id: made.driverId, ...NEAR, accuracy: 5, measured_at: clock.now, received_at: clock.now })
      .onConflict((c) => c.column("driver_id").doUpdateSet({ ...NEAR, measured_at: clock.now, received_at: clock.now })).execute();
  }
  await database.db.deleteFrom("timers").execute();
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("dispatch of a custom category", () => {
  it("offers an airport_van trip only to the driver and car that both hold it; economy to all", async () => {
    const pool = async (category: string) => {
      const tripId = await insertTrip(database.db, await insertRider(database.db), { status: "searching" });
      await database.db.updateTable("trips").set({ zone_id: "Z001", category_id: category, pickup: JSON.stringify(NORRMALM), dropoff: JSON.stringify(SODERMALM), distance_meters: 3000 }).where("trip_id", "=", tripId).execute();
      const trip = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow()) as unknown as Parameters<typeof candidatesFor>[1];
      const got = await database.db.transaction().execute((trx) => candidatesFor(trx, trip, doc, clock.now));
      return new Set(got.candidates.map((c) => c.driverId));
    };
    const van = await pool("airport_van");
    expect(van.has(who["both"]!)).toBe(true);
    for (const name of ["driverOnly", "carOnly", "neither"]) expect(van.has(who[name]!), name).toBe(false);
    const economy = await pool("economy");
    for (const name of ["both", "driverOnly", "carOnly", "neither"]) expect(economy.has(who[name]!), name).toBe(true);
  });
});
