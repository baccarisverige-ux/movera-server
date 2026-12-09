import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { defaultSettings, type CategoryRule } from "../../src/drivers/onboardingSettings.js";
import { newId } from "../../src/ids.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * Contract v0.18.206 (contract.json#categoryRulesAny, CATEGORY-RULES-ANY job 1): any catalog category can have car
 * rules. The three paths that give a car or a driver categories (review, PATCH, PUT), compute-on-read, the driver read,
 * the publish guards (base year, category_in_use), the archive guard, rules-impact and the category audit.
 */

let database: TestDatabase;
let app: FastifyInstance;
let sup: { headers: Record<string, string> };
const clock = { now: new Date("2026-12-07T09:00:00Z") };
const ALL = ["petrol", "diesel", "hybrid", "electric"] as const;
const SE_ROWS = defaultSettings("SE").vehicles.categories;
const VAN_ON: CategoryRule = { category: "airport_van", on: true, minYear: 2018, minSeats: 2, fuels: ["electric"] };
const VAN_OFF: CategoryRule = { category: "airport_van", on: false, minYear: 2015, minSeats: 8, fuels: [...ALL] };

async function addCategory(id: string, seats: number, archived = false) {
  await database.db.insertInto("categories").values({ category_id: id, label: id.replace("_", " "), line: JSON.stringify({ sv: id, fr: id, en: id }), seats, built_in: false, sort: 50, archived_at: archived ? new Date("2026-12-01T10:00:00Z") : null, archived_by: null, archive_reason: archived ? "test" : null, updated_at: clock.now }).onConflict((c) => c.column("category_id").doNothing()).execute();
}

/** PUT the country's draft with these rows (the rest as read), then publish it. */
async function saveRows(country: string, rows: CategoryRule[]) {
  const draft = (await call(app, "GET", `/admin/config/onboarding?country=${country}`, sup.headers)).json();
  return call(app, "PUT", "/admin/config/onboarding", sup.headers, { expectedVersion: draft.version, country, document: { ...draft.document, vehicles: { ...draft.document.vehicles, categories: rows } } });
}
async function publishRows(country: string, rows: CategoryRule[]) {
  const put = await saveRows(country, rows);
  if (put.statusCode !== 200) return put;
  const res = await call(app, "POST", "/admin/config/onboarding/publish", sup.headers, { expectedVersion: put.json().version, country });
  return res;
}
/** A published document stored as is (an old one, written before v0.18.206), with no validation. */
async function storeLive(country: string, rows: CategoryRule[]) {
  const document = { ...defaultSettings(country), version: 1, publishedAt: clock.now.toISOString(), vehicles: { ...defaultSettings(country).vehicles, categories: rows } };
  const live = { doc: "onboarding" as const, zone_id: `standard-${country}`, version: 1, document: JSON.stringify(document), published_at: clock.now, published_by: null };
  await database.db.insertInto("config_live").values(live).onConflict((c) => c.columns(["doc", "zone_id"]).doUpdateSet(live)).execute();
  await database.db.deleteFrom("config_drafts").where("doc", "=", "onboarding").where("zone_id", "=", `standard-${country}`).execute();
}
async function clearLive(country: string) {
  await database.db.deleteFrom("config_history").where("doc", "=", "onboarding").where("zone_id", "=", `standard-${country}`).execute();
  await database.db.deleteFrom("config_live").where("doc", "=", "onboarding").where("zone_id", "=", `standard-${country}`).execute();
  await database.db.deleteFrom("config_drafts").where("doc", "=", "onboarding").where("zone_id", "=", `standard-${country}`).execute();
}

/** A fleet in Sweden with one approved car and its driver (who has the car picked). */
async function carWorld(car: { year?: number; seats?: number; fuel?: string; categoryIds: string[]; status?: string }) {
  const ownerId = await insertDriver(database.db);
  const memberId = await insertDriver(database.db);
  const fleetId = newId("flt");
  await database.db.insertInto("fleets").values({ fleet_id: fleetId, owner_driver_id: ownerId, name: "SE Taxi", org_number: "000000-0000", address: "Gatan 1", country: "SE", city_id: "stockholm_lan", zone_id: "Z001", status: "approved", created_at: clock.now, updated_at: clock.now } as never).execute();
  for (const [id, type] of [[ownerId, "fleet"], [memberId, "driver"]] as const) {
    await database.db.updateTable("drivers").set({ country: "SE", zone_ids: ["Z001"], account_status: "active", account_type: type, fleet_id: fleetId }).where("driver_id", "=", id).execute();
  }
  const vehicleId = newId("veh");
  await database.db.insertInto("vehicles").values({ vehicle_id: vehicleId, fleet_id: fleetId, driver_id: memberId, make: "Volvo", model: "V60", year: car.year ?? 2020, color: "Grey", plate: `CRA${Math.floor(Math.random() * 1e7)}`, seats: car.seats ?? 4, fuel: car.fuel ?? "petrol", category_ids: car.categoryIds, status: car.status ?? "pending", created_at: clock.now, updated_at: clock.now } as never).execute();
  await database.db.updateTable("drivers").set({ vehicle_id: vehicleId, category_ids: car.categoryIds }).where("driver_id", "=", memberId).execute();
  return { vehicleId, memberId };
}
const vehicle = async (id: string) => database.db.selectFrom("vehicles").selectAll().where("vehicle_id", "=", id).executeTakeFirstOrThrow();
const driverVersion = async (id: string) => (await database.db.selectFrom("drivers").select("version").where("driver_id", "=", id).executeTakeFirstOrThrow()).version;
const review = async (id: string, categoryIds: string[]) => call(app, "POST", `/admin/vehicles/${id}/review`, sup.headers, { expectedVersion: (await vehicle(id)).version, decision: "approved", categoryIds });
const patch = async (id: string, body: Record<string, unknown>) => call(app, "PATCH", `/admin/vehicles/${id}`, sup.headers, { expectedVersion: (await vehicle(id)).version, ...body });
const putDriver = async (id: string, categoryIds: string[]) => call(app, "PUT", `/admin/drivers/${id}/categories`, sup.headers, { expectedVersion: await driverVersion(id), categoryIds });
/** The admin's Vehicle view (a PATCH that changes nothing answers it). */
const viewOf = async (id: string) => (await patch(id, { color: "Grey" })).json() as { fitCategories: string[]; ruleProblems?: string[] };
const rowsOf = (body: { document: { vehicles: { categories: CategoryRule[] } } }) => body.document.vehicles.categories;

async function tripIn(zoneId: string, categoryId: string, status: string, kind: "live" | "scheduled" = "live") {
  const t = await insertTrip(database.db, await insertRider(database.db), { status, kind });
  await database.db.updateTable("trips").set({ zone_id: zoneId, category_id: categoryId }).where("trip_id", "=", t).execute();
  return t;
}

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  sup = await adminSession(app, database.db, "super", { now: clock.now });
  await addCategory("airport_van", 8);
  await addCategory("old_custom", 4, true);
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("the three paths: unknown_category vs category_off", () => {
  beforeEach(async () => clearLive("SE"));

  it("review: a custom category with no row is category_off; foo and an archived id are unknown_category", async () => {
    const { vehicleId } = await carWorld({ categoryIds: ["economy"] });
    const off = await review(vehicleId, ["economy", "airport_van"]);
    expect(off.statusCode).toBe(409);
    expect(off.json()).toMatchObject({ code: "invalid_transition", reason: "vehicle_rules_not_met", details: ["airport_van:category_off"] });
    expect((await review(vehicleId, ["economy", "foo"])).json()).toMatchObject({ reason: "vehicle_rules_not_met", details: ["foo:unknown_category"] });
    expect((await review(vehicleId, ["economy", "old_custom"])).json()).toMatchObject({ reason: "vehicle_rules_not_met", details: ["old_custom:unknown_category"] });
  });

  it("review: a custom category that is On is given to a car that fits it, refused (fuel_not_allowed) to one that does not", async () => {
    expect((await publishRows("SE", [...SE_ROWS, VAN_ON])).statusCode).toBe(200);
    const petrol = await carWorld({ categoryIds: ["economy"] });
    expect((await review(petrol.vehicleId, ["economy", "airport_van"])).json()).toMatchObject({ details: ["airport_van:fuel_not_allowed"] });
    const electric = await carWorld({ fuel: "electric", categoryIds: ["economy"] });
    const ok = await review(electric.vehicleId, ["economy", "airport_van"]);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ status: "approved", categoryIds: ["economy", "airport_van"] });
    // fitCategories lists the custom category that fits, and not on the petrol car.
    expect(ok.json().fitCategories).toContain("airport_van");
    expect((await viewOf(petrol.vehicleId)).fitCategories).not.toContain("airport_van");
  });

  it("fitCategories never lists a custom category with no row (Off)", async () => {
    const { vehicleId } = await carWorld({ fuel: "electric", categoryIds: ["economy"], status: "approved" });
    const view = await viewOf(vehicleId);
    expect(view.fitCategories).not.toContain("airport_van");
    expect(view.fitCategories).toContain("economy");
  });

  it("PATCH without categoryIds keeps a stored foo (200, still in ruleProblems); PATCH with ids holding foo is refused (400)", async () => {
    const { vehicleId } = await carWorld({ categoryIds: ["economy", "foo"], status: "approved" });
    const colour = await patch(vehicleId, { color: "Blue" });
    expect(colour.statusCode, colour.body).toBe(200);
    expect(colour.json()).toMatchObject({ color: "Blue", categoryIds: ["economy", "foo"], ruleProblems: ["foo:unknown_category"] });
    expect(colour.json().fitCategories).not.toContain("foo");
    const withIds = await patch(vehicleId, { categoryIds: ["economy", "foo"] });
    expect(withIds.statusCode).toBe(400);
    expect(withIds.json()).toMatchObject({ code: "invalid_request", reason: "category_not_allowed", details: ["foo:unknown_category"] });
    const off = await patch(vehicleId, { categoryIds: ["economy", "airport_van"] });
    expect(off.json()).toMatchObject({ reason: "category_not_allowed", details: ["airport_van:category_off"] });
    expect((await vehicle(vehicleId)).category_ids).toEqual(["economy", "foo"]);
  });

  it("PUT driver categories: an unknown id on his car is refused with unknown_category", async () => {
    const { memberId } = await carWorld({ categoryIds: ["economy", "foo", "old_custom"], status: "approved" });
    const res = await putDriver(memberId, ["economy", "foo"]);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: "invalid_request", reason: "category_not_allowed", details: ["foo:unknown_category"] });
    expect((await putDriver(memberId, ["old_custom"])).json()).toMatchObject({ details: ["old_custom:unknown_category"] });
    expect((await putDriver(memberId, ["economy"])).statusCode).toBe(200);
  });
});

describe("compute-on-read", () => {
  beforeEach(async () => clearLive("SE"));

  it("a stored document without pet reads the SE default pet rule; a missing custom row reads Off (base year, catalog seats, all fuels)", async () => {
    await storeLive("SE", SE_ROWS.filter((r) => r.category !== "pet"));
    const rows = rowsOf((await call(app, "GET", "/admin/config/onboarding?country=SE", sup.headers)).json());
    expect(rows.find((r) => r.category === "pet")).toEqual(SE_ROWS.find((r) => r.category === "pet"));
    expect(rows.find((r) => r.category === "airport_van")).toEqual(VAN_OFF);
    // Nothing written into the stored documents.
    const live = await database.db.selectFrom("config_live").select("document").where("doc", "=", "onboarding").where("zone_id", "=", "standard-SE").executeTakeFirstOrThrow();
    expect((live.document as { vehicles: { categories: CategoryRule[] } }).vehicles.categories.map((r) => r.category)).not.toContain("pet");
    // A car with pet is checked against the default pet rule (it fits).
    const { vehicleId } = await carWorld({ categoryIds: ["economy"] });
    expect((await review(vehicleId, ["economy", "pet"])).statusCode).toBe(200);
  });

  it("a stored 7-rule document loads unchanged", async () => {
    await storeLive("SE", SE_ROWS);
    const rows = rowsOf((await call(app, "GET", "/admin/config/onboarding?country=SE", sup.headers)).json());
    expect(rows.slice(0, 7)).toEqual(SE_ROWS);
  });

  it("the driver read leaves out the stored row of an archived category; the admin read keeps it", async () => {
    await storeLive("SE", [...SE_ROWS, { category: "old_custom", on: false, minYear: 2015, minSeats: 4, fuels: [...ALL] }]);
    const admin = rowsOf((await call(app, "GET", "/admin/config/onboarding?country=SE", sup.headers)).json());
    expect(admin.map((r) => r.category)).toContain("old_custom");
    const driver = (await signIn(app, TEST_PHONES[0]!, "driver")).headers;
    const read = await call(app, "GET", "/driver/onboarding/settings?country=SE", driver);
    expect(read.statusCode, read.body).toBe(200);
    const ids = (read.json().vehicles.categories as CategoryRule[]).map((r) => r.category);
    expect(ids).not.toContain("old_custom");
    expect(ids).toContain("airport_van");
  });
});

describe("publish guards", () => {
  beforeEach(async () => {
    await clearLive("SE");
    await database.db.updateTable("trips").set({ status: "completed" }).where("category_id", "in", ["airport_van", "pet"]).execute();
  });

  it("a row for foo is refused; a row for an archived category saves", async () => {
    const foo = await saveRows("SE", [...SE_ROWS, { ...VAN_OFF, category: "foo" }]);
    expect(foo.statusCode).toBe(400);
    expect(foo.json().message).toContain("vehicles.categories: unknown category foo");
    expect((await saveRows("SE", [...SE_ROWS, { ...VAN_OFF, category: "old_custom" }])).statusCode).toBe(200);
  });

  it("base year: an On custom category older than the built-in base year is refused; an Off one is not checked", async () => {
    const old = await publishRows("SE", [...SE_ROWS, { ...VAN_ON, minYear: 2010, fuels: [...ALL] }]);
    expect(old.statusCode).toBe(400);
    expect(old.json().message).toContain("vehicles.airport_van: the year cannot be older than 2015");
    expect((await publishRows("SE", [...SE_ROWS, { ...VAN_OFF, minYear: 2010 }])).statusCode).toBe(200);
    expect((await publishRows("SE", [...SE_ROWS, { ...VAN_ON, minYear: 2015 }])).statusCode).toBe(200);
  });

  it("category_in_use: switching a category Off while trips are booked in the country (a trip in another country or a finished one does not count)", async () => {
    expect((await publishRows("SE", [...SE_ROWS, VAN_ON])).statusCode).toBe(200);
    await tripIn("Z001", "airport_van", "in_trip");
    await tripIn("Z001", "airport_van", "accepted");
    await tripIn("FR-PC", "airport_van", "in_trip");
    await tripIn("Z001", "airport_van", "completed");
    const off = await publishRows("SE", [...SE_ROWS, { ...VAN_ON, on: false }]);
    expect(off.statusCode).toBe(409);
    expect(off.json()).toMatchObject({ code: "invalid_transition", reason: "category_in_use", details: ["airport_van:2"] });
  });

  it("category_in_use: a published document that simply omits a custom row that was On counts it as switched Off", async () => {
    expect((await publishRows("SE", [...SE_ROWS, VAN_ON])).statusCode).toBe(200);
    await tripIn("Z001", "airport_van", "accepted");
    const omitted = await publishRows("SE", SE_ROWS);
    expect(omitted.statusCode).toBe(409);
    expect(omitted.json()).toMatchObject({ reason: "category_in_use", details: ["airport_van:1"] });
  });

  it("category_in_use applies to built-in categories too (a reservation counts)", async () => {
    await tripIn("Z001", "pet", "accepted", "scheduled");
    const off = await publishRows("SE", SE_ROWS.map((r) => (r.category === "pet" ? { ...r, on: false } : r)));
    expect(off.statusCode).toBe(409);
    expect(off.json()).toMatchObject({ reason: "category_in_use", details: ["pet:1"] });
  });

  it("onboarding publish writes one config.publish audit row (target onboarding, zone standard-SE, the version)", async () => {
    const res = await publishRows("SE", [...SE_ROWS, VAN_OFF]);
    expect(res.statusCode).toBe(200);
    const rows = await database.db.selectFrom("admin_audit").selectAll().where("action", "=", "config.publish").where("target_id", "=", "onboarding").where("zone_id", "=", "standard-SE").orderBy("at", "desc").execute();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]).toMatchObject({ target_type: "config", target_id: "onboarding", zone_id: "standard-SE" });
    expect(rows[0]!.detail).toMatchObject({ version: res.json().version });
  });
});

describe("archive guard (category_rules_on)", () => {
  it("archive works for a category with no rule row anywhere", async () => {
    await clearLive("SE");
    await addCategory("no_rule_cat", 4);
    const res = await call(app, "POST", "/admin/categories/no_rule_cat/archive", sup.headers, { reason: "test" });
    expect(res.statusCode, res.body).toBe(200);
  });

  it("archiving a built-in category while a country uses the defaults (On there) is refused", async () => {
    await clearLive("SE");
    await database.db.updateTable("trips").set({ status: "completed" }).where("category_id", "=", "pet").execute();
    const res = await call(app, "POST", "/admin/categories/pet/archive", sup.headers, { reason: "test" });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "invalid_transition", reason: "category_rules_on" });
    expect(res.json().details).toContain("country:SE");
    expect((await database.db.selectFrom("categories").select("archived_at").where("category_id", "=", "pet").executeTakeFirstOrThrow()).archived_at).toBeNull();
  });

  it("archive is refused while the rule is On in a country", async () => {
    await clearLive("SE");
    await database.db.updateTable("trips").set({ status: "completed" }).where("category_id", "=", "airport_van").execute();
    expect((await publishRows("SE", [...SE_ROWS, VAN_ON])).statusCode).toBe(200);
    const res = await call(app, "POST", "/admin/categories/airport_van/archive", sup.headers, { reason: "test" });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "invalid_transition", reason: "category_rules_on", details: ["country:SE"] });
    expect((await publishRows("SE", [...SE_ROWS, { ...VAN_ON, on: false }])).statusCode).toBe(200);
  });
});

describe("read-only admin reads (settings.read)", () => {
  it("GET /admin/config/onboarding/rules-impact: cars and drivers that would no longer fit the draft", async () => {
    await clearLive("SE");
    await database.db.updateTable("trips").set({ status: "completed" }).where("category_id", "=", "airport_van").execute();
    expect((await publishRows("SE", [...SE_ROWS, { ...VAN_ON, fuels: [...ALL] }])).statusCode).toBe(200);
    const a = await carWorld({ categoryIds: ["economy", "airport_van"], status: "approved" });
    await carWorld({ categoryIds: ["economy"], status: "approved" });
    expect((await call(app, "GET", "/admin/config/onboarding/rules-impact?country=SE", sup.headers)).json()).toEqual({ country: "SE", categories: [] });
    expect((await saveRows("SE", [...SE_ROWS, VAN_ON])).statusCode).toBe(200);
    const impact = (await call(app, "GET", "/admin/config/onboarding/rules-impact?country=SE", sup.headers)).json();
    const van = impact.categories.find((c: { categoryId: string }) => c.categoryId === "airport_van");
    expect(van).toMatchObject({ categoryId: "airport_van", tripsInUse: 0 });
    expect(van.carsNoLongerFit).toBeGreaterThanOrEqual(2);
    expect(van.driversNoLongerFit).toBeGreaterThanOrEqual(1);
    expect(a.vehicleId).toBeTruthy();
    const compliance = await adminSession(app, database.db, "compliance", { now: clock.now });
    expect((await call(app, "GET", "/admin/config/onboarding/rules-impact?country=SE", compliance.headers)).statusCode).toBe(403);
    expect((await publishRows("SE", [...SE_ROWS, VAN_ON])).statusCode).toBe(200);
  });

  it("GET /admin/category-audit: missing seed rows, unknown ids, zones on with a zero price; read only", async () => {
    await storeLive("SE", SE_ROWS.filter((r) => r.category !== "pet"));
    await carWorld({ categoryIds: ["economy", "zzz_unknown"], status: "approved" });
    const pricing = await database.db.selectFrom("config_live").select(["zone_id", "document"]).where("doc", "=", "pricing").where("zone_id", "=", "Z001").executeTakeFirst();
    expect(pricing).toBeDefined();
    if (pricing) {
      const doc = pricing.document as { categories: Record<string, Record<string, unknown>> };
      const economy = doc.categories["economy"] as Record<string, { amountMinor: number; currency: string }>;
      const zero = (k: string) => ({ ...economy[k]!, amountMinor: 0 });
      // Real CategoryPricing money fields are Money objects (fixtures/config/pricing_document.json).
      doc.categories["airport_van"] = { ...economy, enabled: true, base: zero("base"), perKm: zero("perKm"), perMin: zero("perMin"), minimum: zero("minimum") };
      await database.db.updateTable("config_live").set({ document: JSON.stringify(doc) }).where("doc", "=", "pricing").where("zone_id", "=", "Z001").execute();
    }
    const before = await database.db.selectFrom("config_live").select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirstOrThrow();
    const res = await call(app, "GET", "/admin/category-audit", sup.headers);
    expect(res.statusCode, res.body).toBe(200);
    const se = res.json().countries.find((c: { country: string }) => c.country === "SE");
    expect(se.missingSeedRows).toEqual(["pet"]);
    expect(se.unknownIds).toContainEqual({ categoryId: "zzz_unknown", cars: 1, drivers: 1 });
    expect(se.zonesOnWithoutPrice).toContainEqual({ zoneId: "Z001", categoryId: "airport_van" });
    // economy keeps its real (non-zero) Money prices: not reported.
    expect(se.zonesOnWithoutPrice).not.toContainEqual({ zoneId: "Z001", categoryId: "economy" });
    expect(typeof res.json().generatedAt).toBe("string");
    const after = await database.db.selectFrom("config_live").select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirstOrThrow();
    expect(after.n).toBe(before.n);
    const compliance = await adminSession(app, database.db, "compliance", { now: clock.now });
    expect((await call(app, "GET", "/admin/category-audit", compliance.headers)).statusCode).toBe(403);
  });
});
