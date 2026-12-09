import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import type { DispatchDoc } from "../../src/dispatch/engine.js";
import { candidatesFor } from "../../src/dispatch/runtime/candidates.js";
import { defaultSettings, driverReadSettings, moreProblems, settingsProblems, type CategoryRule, type OnboardingSettings } from "../../src/drivers/onboardingSettings.js";
import { newId } from "../../src/ids.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { NORRMALM, SODERMALM, call, testWorld } from "../support/world.js";

/**
 * Contract v0.18.206 (contract.json#categoryRulesAny.moreRules; owner 2026-12-09 "Yes must have rules of course"):
 * per-category maxAgeYears, minDoors, bodyTypes, requiredFeatures, checked only while the country's
 * vehicles.moreRulesOn is true (ships OFF): the contract fixture cases, the admin save check, the driver read, the
 * approval (review) and the dispatch filter. No gender data.
 */
type MoreFixture = { nowYear: number; rows: Record<string, CategoryRule>; cases: Array<{ name: string; moreRulesOn: boolean; hybridElectricExempt?: boolean; category: string; car: { year: number; seats: number; fuel: "petrol" | "diesel" | "hybrid" | "electric"; doors?: number; bodyType?: string; features?: string[] }; petsOptIn: boolean; problems: string[] }> };
const FX = (JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/category_rules_any.json`, "utf8")) as { moreRules: MoreFixture }).moreRules;
const settingsWith = (rows: CategoryRule[], on: boolean, exempt = false): OnboardingSettings => {
  const d = defaultSettings("SE");
  return { ...d, vehicles: { ...d.vehicles, categories: rows, moreRulesOn: on, ...(exempt ? { hybridElectricExempt: true } : {}) } };
};

describe("moreRules: the contract fixture cases", () => {
  for (const c of FX.cases) {
    it(c.name, () => {
      const s = settingsWith(Object.values(FX.rows), c.moreRulesOn, c.hybridElectricExempt === true);
      const rule = FX.rows[c.category]!;
      const got = moreProblems({ ...c.car, petsOptIn: c.petsOptIn }, s, rule, new Date(Date.UTC(FX.nowYear, 5, 1))).map((p) => `${c.category}:${p}`);
      expect(got).toEqual(c.problems);
    });
  }
});

describe("moreRules: save check and driver read", () => {
  it("refuses unknown body types, unknown features and doors out of range; accepts the recommended shape", () => {
    const base = defaultSettings("SE");
    const bad = { ...base, vehicles: { ...base.vehicles, moreRulesOn: true, categories: base.vehicles.categories.map((r) => (r.category === "comfort" ? { ...r, minDoors: 7, bodyTypes: ["limo"], requiredFeatures: ["gender"] } : r)) } };
    expect(settingsProblems(bad)).toEqual(expect.arrayContaining(["vehicles.comfort: doors must be 2 to 5", "vehicles.comfort: unknown or repeated body type", "vehicles.comfort: unknown or repeated feature"]));
    const good = { ...base, vehicles: { ...base.vehicles, categories: base.vehicles.categories.map((r) => (r.category === "comfort" ? { ...r, maxAgeYears: 6, minDoors: 4, bodyTypes: ["sedan", "suv"], requiredFeatures: [] } : r)) } };
    expect(settingsProblems(good)).toEqual([]);
  });
  it("the driver read leaves the four fields out while the switch is off and keeps them when on", () => {
    const rows = [{ ...FX.rows["comfort"]! }];
    const off = driverReadSettings(settingsWith(rows, false), new Date("2026-12-09T00:00:00Z"));
    expect(Object.keys(off.vehicles.categories[0]!).sort()).toEqual(["category", "fuels", "minSeats", "minYear", "on"]);
    const on = driverReadSettings(settingsWith(rows, true), new Date("2026-12-09T00:00:00Z"));
    expect(on.vehicles.categories[0]).toMatchObject({ maxAgeYears: 6, minDoors: 4, bodyTypes: ["sedan", "suv"] });
  });
  it("defaults ship OFF in every country", () => {
    for (const c of ["SE", "FR", "TN"]) expect(defaultSettings(c).vehicles.moreRulesOn).toBe(false);
  });
});

let database: TestDatabase;
let app: FastifyInstance;
let sup: { headers: Record<string, string> };
const clock = { now: new Date("2026-12-09T12:00:00Z") };
const doc = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/dispatch_document.json`, "utf8")) as DispatchDoc;
const NEAR = { lat: 59.3335, lng: 18.0655 };
const COMFORT: CategoryRule = { category: "comfort", on: true, minYear: 2015, minSeats: 4, fuels: ["petrol", "diesel", "hybrid", "electric"], minDoors: 4, bodyTypes: ["sedan", "suv"] };

async function storeLive(on: boolean) {
  const d = defaultSettings("SE");
  const document = { ...d, version: 1, publishedAt: clock.now.toISOString(), vehicles: { ...d.vehicles, moreRulesOn: on, categories: d.vehicles.categories.map((r) => (r.category === "comfort" ? COMFORT : r)) } };
  const live = { doc: "onboarding" as const, zone_id: "standard-SE", version: 1, document: JSON.stringify(document), published_at: clock.now, published_by: null };
  await database.db.insertInto("config_live").values(live).onConflict((c) => c.columns(["doc", "zone_id"]).doUpdateSet(live)).execute();
}

/** A fleet in Sweden with one car (doors / body given or not) and its driver online near Norrmalm. */
async function carWorld(car: { doors: number | null; bodyType: string | null; status?: string }) {
  const ownerId = await insertDriver(database.db);
  const memberId = await insertDriver(database.db);
  const fleetId = newId("flt");
  await database.db.insertInto("fleets").values({ fleet_id: fleetId, owner_driver_id: ownerId, name: "SE Taxi", org_number: "000000-0000", address: "Gatan 1", country: "SE", city_id: "stockholm_lan", zone_id: "Z001", status: "approved", created_at: clock.now, updated_at: clock.now } as never).execute();
  for (const [id, type] of [[ownerId, "fleet"], [memberId, "driver"]] as const) {
    await database.db.updateTable("drivers").set({ country: "SE", zone_ids: ["Z001"], account_status: "active", account_type: type, fleet_id: fleetId }).where("driver_id", "=", id).execute();
  }
  const vehicleId = newId("veh");
  await database.db.insertInto("vehicles").values({ vehicle_id: vehicleId, fleet_id: fleetId, driver_id: memberId, make: "Volvo", model: "S60", year: 2022, color: "Black", plate: `MRL${Math.floor(Math.random() * 1e7)}`, seats: 4, fuel: "petrol", doors: car.doors, body_type: car.bodyType, category_ids: ["economy", "comfort"], status: car.status ?? "approved", created_at: clock.now, updated_at: clock.now } as never).execute();
  await database.db.updateTable("drivers").set({ vehicle_id: vehicleId, category_ids: ["economy", "comfort"], online_status: "online", last_free_at: clock.now }).where("driver_id", "=", memberId).execute();
  await database.db.insertInto("driver_locations").values({ driver_id: memberId, ...NEAR, accuracy: 5, measured_at: clock.now, received_at: clock.now })
    .onConflict((c) => c.column("driver_id").doUpdateSet({ ...NEAR, measured_at: clock.now, received_at: clock.now })).execute();
  return { vehicleId, memberId };
}

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  sup = await adminSession(app, database.db, "super", { now: clock.now });
  await database.db.insertInto("config_live").values({ doc: "dispatch", zone_id: "Z001", version: 1, document: JSON.stringify(doc), published_at: clock.now, published_by: null }).execute();
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("moreRules: approval and dispatch (switch on vs off)", () => {
  beforeEach(async () => {
    await database.db.deleteFrom("timers").execute();
  });
  it("review refuses a 2-door hatchback for comfort only while the switch is on", async () => {
    await storeLive(true);
    const { vehicleId } = await carWorld({ doors: 2, bodyType: "hatchback", status: "pending" });
    const v = await database.db.selectFrom("vehicles").select("version").where("vehicle_id", "=", vehicleId).executeTakeFirstOrThrow();
    const res = await call(app, "POST", `/admin/vehicles/${vehicleId}/review`, sup.headers, { expectedVersion: v.version, decision: "approved", categoryIds: ["economy", "comfort"] });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ reason: "vehicle_rules_not_met", details: ["comfort:too_few_doors", "comfort:body_type_not_allowed"] });
    await storeLive(false);
    const ok = await call(app, "POST", `/admin/vehicles/${vehicleId}/review`, sup.headers, { expectedVersion: v.version, decision: "approved", categoryIds: ["economy", "comfort"] });
    expect(ok.statusCode).toBe(200);
  });
  it("PATCH stores doors, body type and features; the admin view shows them", async () => {
    await storeLive(true);
    const { vehicleId } = await carWorld({ doors: null, bodyType: null });
    const v = await database.db.selectFrom("vehicles").select("version").where("vehicle_id", "=", vehicleId).executeTakeFirstOrThrow();
    const res = await call(app, "PATCH", `/admin/vehicles/${vehicleId}`, sup.headers, { expectedVersion: v.version, doors: 4, bodyType: "sedan", features: ["child_seat"] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ doors: 4, bodyType: "sedan", features: ["child_seat"] });
    expect(res.json().fitCategories).toContain("comfort");
  });
  it("dispatch offers a comfort trip only to a car that fits while the switch is on; off = unchanged", async () => {
    const fits = await carWorld({ doors: 4, bodyType: "sedan" });
    const misfit = await carWorld({ doors: 2, bodyType: "hatchback" });
    const pool = async (category: string) => {
      const tripId = await insertTrip(database.db, await insertRider(database.db), { status: "searching" });
      await database.db.updateTable("trips").set({ zone_id: "Z001", category_id: category, pickup: JSON.stringify(NORRMALM), dropoff: JSON.stringify(SODERMALM), distance_meters: 3000 }).where("trip_id", "=", tripId).execute();
      const trip = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow()) as unknown as Parameters<typeof candidatesFor>[1];
      const got = await database.db.transaction().execute((trx) => candidatesFor(trx, trip, doc, clock.now));
      return new Set(got.candidates.map((c) => c.driverId));
    };
    await storeLive(true);
    const on = await pool("comfort");
    expect(on.has(fits.memberId)).toBe(true);
    expect(on.has(misfit.memberId)).toBe(false);
    const economy = await pool("economy");
    expect(economy.has(misfit.memberId)).toBe(true);
    await storeLive(false);
    const off = await pool("comfort");
    expect(off.has(fits.memberId) && off.has(misfit.memberId)).toBe(true);
  });
});
