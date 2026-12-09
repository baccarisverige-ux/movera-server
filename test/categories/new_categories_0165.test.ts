import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { MIGRATIONS_DIR } from "../../src/db/migrate.js";
import type { DispatchDoc } from "../../src/dispatch/engine.js";
import { candidatesFor } from "../../src/dispatch/runtime/candidates.js";
import { freeDriversFor } from "../../src/dispatch/tools.js";
import { computedRules, loadCatalog } from "../../src/drivers/categoryRules.js";
import { defaultSettings, type CategoryRule } from "../../src/drivers/onboardingSettings.js";
import { HARD_REQUIRED_FEATURES, NEW_CATEGORY_IDS, approvedFeatures } from "../../src/categories/newCategories.js";
import { newId } from "../../src/ids.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { NORRMALM, SODERMALM, call, signIn, testWorld } from "../support/world.js";

/**
 * NEW CATEGORIES (Rules plan/NEWCAT-STEPS-S1.md S-2 + F + G + I; migration 0165): Wheelchair, Booster seat (= the existing
 * child_seat extra relabelled), Pet (unchanged row), Premium Electric, Women for women, Courier, Transport. Normal
 * categories: OFF until the admin switches them on per country, prices / year / seats / texts set in admin. Wheelchair is
 * never dispatched to a car without the APPROVED wheelchair features; car features count only after admin approval. No
 * gender data anywhere.
 */
const NEW_ROWS = ["wheelchair", "premium_electric", "women_for_women", "courier", "transport"] as const;
const SEVEN = ["wheelchair", "child_seat", "pet", "premium_electric", "women_for_women", "courier", "transport"] as const;
const WHEELCHAIR_FEATURES = ["ramp_or_lift", "wheelchair_restraints"];

let database: TestDatabase;
let app: FastifyInstance;
let sup: { headers: Record<string, string> };
const clock = { now: new Date("2026-12-09T12:00:00Z") };
const dispatchDoc = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/dispatch_document.json`, "utf8")) as DispatchDoc;
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8")) as Record<string, unknown>;
const NEAR = { lat: 59.3335, lng: 18.0655 };

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  sup = await adminSession(app, database.db, "super", { now: clock.now });
  await database.db.insertInto("config_live").values({ doc: "dispatch", zone_id: "Z001", version: 1, document: JSON.stringify(dispatchDoc), published_at: clock.now, published_by: null }).execute();
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("migration 0165: the new catalog rows", () => {
  it("0165_additive_and_idempotent: five new rows, not built-in; a second run changes nothing", async () => {
    const before = await database.db.selectFrom("categories").selectAll().orderBy("category_id").execute();
    for (const id of NEW_ROWS) expect(before.find((r) => r.category_id === id), id).toMatchObject({ built_in: false, archived_at: null });
    // A second run of the file (ON CONFLICT DO NOTHING, IF NOT EXISTS, guarded relabel) is a no-op.
    await database.pool.query(readFileSync(join(MIGRATIONS_DIR, "0165_new_categories.sql"), "utf8"));
    const after = await database.db.selectFrom("categories").selectAll().orderBy("category_id").execute();
    expect(after).toEqual(before);
    expect(NEW_CATEGORY_IDS).toEqual([...NEW_ROWS]);
  });
  it("seed rows keep their keys (Rule 21): pet unchanged, booster seat = child_seat relabelled, no booster_seat key", async () => {
    const rows = await database.db.selectFrom("categories").selectAll().execute();
    const ids = rows.map((r) => r.category_id);
    for (const id of ["economy", "comfort", "premium", "priority", "xl", "electric", "pet", "child_seat"]) expect(ids).toContain(id);
    expect(ids).not.toContain("booster_seat");
    expect(rows.find((r) => r.category_id === "pet")).toMatchObject({ label: "Movera Pet", built_in: true }); // pet_row_unchanged_key
    const child = rows.find((r) => r.category_id === "child_seat")!;
    expect(child).toMatchObject({ label: "Booster seat", built_in: true });
    expect((child.line as Record<string, string>)["en"]).toBe("Car with a booster seat for children");
  });
  it("the relabel leaves a child_seat label the admin already changed", async () => {
    await database.db.updateTable("categories").set({ label: "Barnstol" }).where("category_id", "=", "child_seat").execute();
    await database.pool.query(readFileSync(join(MIGRATIONS_DIR, "0165_new_categories.sql"), "utf8"));
    expect((await database.db.selectFrom("categories").select("label").where("category_id", "=", "child_seat").executeTakeFirstOrThrow()).label).toBe("Barnstol");
    await database.db.updateTable("categories").set({ label: "Booster seat" }).where("category_id", "=", "child_seat").execute();
  });
  it("defaults: names and texts sv/en/fr filled; Courier 2 seats, Transport = XL seats, the others 4", async () => {
    const list = (await call(app, "GET", "/admin/categories", sup.headers)).json() as { categories: Array<{ id: string; label: string; seats: number; line: Record<string, string> }> };
    const byId = new Map(list.categories.map((c) => [c.id, c]));
    for (const id of NEW_ROWS) {
      const c = byId.get(id)!;
      expect(c.label.length, id).toBeGreaterThan(0);
      for (const lang of ["sv", "en", "fr"]) expect(c.line[lang]!.length, `${id}.${lang}`).toBeGreaterThan(0);
    }
    expect(byId.get("courier")!.seats).toBe(2);
    expect(byId.get("transport")!.seats).toBe(byId.get("xl")!.seats);
    for (const id of ["wheelchair", "premium_electric", "women_for_women"]) expect(byId.get(id)!.seats).toBe(4);
  });
  it("no_gender_field_anywhere: no column, no row field, no feature reads gender", async () => {
    const cols = await database.pool.query("SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name ILIKE '%gender%'");
    expect(cols.rows).toEqual([]);
    const sqlText = readFileSync(join(MIGRATIONS_DIR, "0165_new_categories.sql"), "utf8").split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    expect(sqlText).not.toMatch(/gender|female|woman_only|women_only/i);
    expect(Object.values(HARD_REQUIRED_FEATURES).flat().join(",")).not.toMatch(/gender/i);
  });
});

describe("per-country settings: OFF by default, admin sets year / seats / texts", () => {
  it("new_rows_inactive: every new row reads Off in SE, FR and TN", async () => {
    const catalog = await loadCatalog(database.db);
    for (const country of ["SE", "FR", "TN"]) {
      const rows = computedRules(country, defaultSettings(country).vehicles.categories, catalog, false);
      for (const id of NEW_ROWS) expect(rows.find((r) => r.category === id), `${country}.${id}`).toMatchObject({ on: false });
    }
  });
  it("Premium Electric defaults to Premium's oldest year and electric only; Courier 2 seats; Wheelchair needs ramp + straps", async () => {
    const catalog = await loadCatalog(database.db);
    const stored: CategoryRule[] = defaultSettings("SE").vehicles.categories.map((r) => (r.category === "premium" ? { ...r, minYear: 2021 } : r));
    const rows = computedRules("SE", stored, catalog, false);
    expect(rows.find((r) => r.category === "premium_electric")).toMatchObject({ on: false, minYear: 2021, fuels: ["electric"] });
    expect(rows.find((r) => r.category === "courier")).toMatchObject({ on: false, minSeats: 2 });
    expect(rows.find((r) => r.category === "wheelchair")).toMatchObject({ on: false, requiredFeatures: WHEELCHAIR_FEATURES });
    // A stored row (the admin's per-country setting) wins over every default.
    const set = computedRules("SE", [...stored, { category: "premium_electric", on: true, minYear: 2023, minSeats: 4, fuels: ["electric", "hybrid"] }], catalog, false);
    expect(set.find((r) => r.category === "premium_electric")).toMatchObject({ on: true, minYear: 2023, fuels: ["electric", "hybrid"] });
  });
  it("Women for women and Courier have a normal switch: the admin edits and the row is a plain catalog row (no lock)", async () => {
    for (const id of ["women_for_women", "courier"]) {
      const res = await call(app, "PUT", `/admin/categories/${id}`, sup.headers, { label: id === "courier" ? "Courier" : "Women for women", seats: 3, line: { sv: "Text sv", fr: "Texte fr", en: "Text en" } });
      expect(res.statusCode, id).toBe(200);
      expect(res.json()).toMatchObject({ id, seats: 3, line: { sv: "Text sv", fr: "Texte fr", en: "Text en" } });
      expect(Object.keys(res.json()).sort()).toEqual(["builtIn", "id", "label", "line", "seats", "sort"]);
    }
  });
});

describe("rider config: rows come from the zone document + catalog", () => {
  it("rider_config_hides_inactive, then rider_config_lists_all_active", async () => {
    const doc = sample("rider_app_config");
    const live = (document: Record<string, unknown>) => ({ doc: "rider_app_config" as const, zone_id: "Z001", version: 1, document: JSON.stringify(document), published_at: clock.now, published_by: null });
    await database.db.insertInto("config_live").values(live(doc)).onConflict((c) => c.columns(["doc", "zone_id"]).doUpdateSet(live(doc))).execute();
    const rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
    const read = async () => {
      const got = (await call(app, "GET", "/rider/config?zoneId=Z001", rider)).json();
      return ((got.document ?? got).catalog.categories as Array<{ id: string; label: string; line: Record<string, string> }>);
    };
    const off = (await read()).map((c) => c.id);
    for (const id of NEW_ROWS) expect(off, id).not.toContain(id);
    // The admin switches the seven rows on in the test zone.
    const catalog = doc["catalog"] as { categories: Array<Record<string, unknown>> };
    const extra = SEVEN.filter((id) => !catalog.categories.some((c) => c["id"] === id)).map((id, i) => ({ id, label: id, seats: 4, sort: 50 + i }));
    const on = { ...doc, catalog: { ...catalog, categories: [...catalog.categories, ...extra] } };
    await database.db.updateTable("config_live").set({ document: JSON.stringify(on) }).where("doc", "=", "rider_app_config").where("zone_id", "=", "Z001").execute();
    const shown = await read();
    for (const id of SEVEN) expect(shown.map((c) => c.id), id).toContain(id);
    expect(shown.find((c) => c.id === "child_seat")!.label).toBe("Booster seat");
    expect(shown.find((c) => c.id === "wheelchair")!.line["sv"]!.length).toBeGreaterThan(0);
  });
});

/* ---------------------------------------------------------------- dispatch: wheelchair + feature approval */

async function storeOnboarding(rows: CategoryRule[], moreRulesOn: boolean) {
  const d = defaultSettings("SE");
  const byId = new Map(rows.map((r) => [r.category, r]));
  const categories = [...d.vehicles.categories.map((r) => byId.get(r.category) ?? r), ...rows.filter((r) => !d.vehicles.categories.some((x) => x.category === r.category))];
  const document = { ...d, version: 1, publishedAt: clock.now.toISOString(), vehicles: { ...d.vehicles, moreRulesOn, categories } };
  const live = { doc: "onboarding" as const, zone_id: "standard-SE", version: 1, document: JSON.stringify(document), published_at: clock.now, published_by: null };
  await database.db.insertInto("config_live").values(live).onConflict((c) => c.columns(["doc", "zone_id"]).doUpdateSet(live)).execute();
}

/** A fleet in Sweden with one car and its driver online near Norrmalm. */
async function carWorld(car: { categories: string[]; carCategories?: string[]; features: string[] | null; featuresStatus: string | null; status?: string }) {
  const ownerId = await insertDriver(database.db);
  const memberId = await insertDriver(database.db);
  const fleetId = newId("flt");
  await database.db.insertInto("fleets").values({ fleet_id: fleetId, owner_driver_id: ownerId, name: "SE Taxi", org_number: "000000-0000", address: "Gatan 1", country: "SE", city_id: "stockholm_lan", zone_id: "Z001", status: "approved", created_at: clock.now, updated_at: clock.now } as never).execute();
  for (const [id, type] of [[ownerId, "fleet"], [memberId, "driver"]] as const) {
    await database.db.updateTable("drivers").set({ country: "SE", zone_ids: ["Z001"], account_status: "active", account_type: type, fleet_id: fleetId }).where("driver_id", "=", id).execute();
  }
  const vehicleId = newId("veh");
  await database.db.insertInto("vehicles").values({ vehicle_id: vehicleId, fleet_id: fleetId, driver_id: memberId, make: "VW", model: "Caddy", year: 2022, color: "White", plate: `NWC${Math.floor(Math.random() * 1e7)}`, seats: 4, fuel: "petrol", doors: 5, body_type: "mpv", features: car.features, features_status: car.featuresStatus, category_ids: car.carCategories ?? car.categories, status: car.status ?? "approved", created_at: clock.now, updated_at: clock.now } as never).execute();
  await database.db.updateTable("drivers").set({ vehicle_id: vehicleId, category_ids: car.categories, online_status: "online", last_free_at: clock.now }).where("driver_id", "=", memberId).execute();
  await database.db.insertInto("driver_locations").values({ driver_id: memberId, ...NEAR, accuracy: 5, measured_at: clock.now, received_at: clock.now })
    .onConflict((c) => c.column("driver_id").doUpdateSet({ ...NEAR, measured_at: clock.now, received_at: clock.now })).execute();
  return { vehicleId, memberId };
}

async function tripOf(category: string) {
  const tripId = await insertTrip(database.db, await insertRider(database.db), { status: "searching" });
  await database.db.updateTable("trips").set({ zone_id: "Z001", category_id: category, pickup: JSON.stringify(NORRMALM), dropoff: JSON.stringify(SODERMALM), distance_meters: 3000 }).where("trip_id", "=", tripId).execute();
  return (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow()) as unknown as Parameters<typeof candidatesFor>[1];
}

async function pool(category: string) {
  const trip = await tripOf(category);
  const got = await database.db.transaction().execute((trx) => candidatesFor(trx, trip, dispatchDoc, clock.now));
  return new Set(got.candidates.map((c) => c.driverId));
}

describe("dispatch: wheelchair never to a car without the approved feature", () => {
  beforeEach(async () => {
    await database.db.deleteFrom("timers").execute();
    await database.db.updateTable("drivers").set({ online_status: "offline" }).execute();
    await database.db.deleteFrom("config_live").where("doc", "=", "onboarding").execute();
  });
  it("wheelchair_never_fallback_to_car_without_feature (switch off everywhere: the hard rule still holds)", async () => {
    const ok = await carWorld({ categories: ["economy", "wheelchair"], features: WHEELCHAIR_FEATURES, featuresStatus: "approved" });
    const none = await carWorld({ categories: ["economy", "wheelchair"], features: null, featuresStatus: null });
    const rampOnly = await carWorld({ categories: ["economy", "wheelchair"], features: ["ramp_or_lift"], featuresStatus: "approved" });
    // Checker MED 9 fallback: an approved car with no categories stored does not narrow the driver's own types.
    const legacy = await carWorld({ categories: ["economy", "wheelchair"], carCategories: [], features: null, featuresStatus: null });
    const got = await pool("wheelchair");
    expect(got.has(ok.memberId)).toBe(true);
    for (const [name, w] of [["none", none], ["rampOnly", rampOnly], ["legacy", legacy]] as const) expect(got.has(w.memberId), name).toBe(false);
    // Economy is unchanged for all of them.
    const economy = await pool("economy");
    for (const w of [ok, none, rampOnly, legacy]) expect(economy.has(w.memberId)).toBe(true);
    // The group / radar-zone picker (freeDriversFor) follows the same rule.
    const trip = await tripOf("wheelchair");
    const free = await freeDriversFor(database.db, trip, { only: [ok.memberId, none.memberId, legacy.memberId], limit: 10, now: clock.now });
    expect(free).toEqual([ok.memberId]);
  });
  it("feature_pending_not_used_in_dispatch, feature_rejected_not_used, feature_approved_used_in_dispatch", async () => {
    const pending = await carWorld({ categories: ["wheelchair"], features: WHEELCHAIR_FEATURES, featuresStatus: "pending" });
    const rejected = await carWorld({ categories: ["wheelchair"], features: WHEELCHAIR_FEATURES, featuresStatus: "rejected" });
    const approved = await carWorld({ categories: ["wheelchair"], features: WHEELCHAIR_FEATURES, featuresStatus: "approved" });
    const got = await pool("wheelchair");
    expect(got.has(pending.memberId)).toBe(false);
    expect(got.has(rejected.memberId)).toBe(false);
    expect(got.has(approved.memberId)).toBe(true);
    expect(approvedFeatures({ features: WHEELCHAIR_FEATURES, features_status: "pending" })).toEqual([]);
    expect(approvedFeatures({ features: WHEELCHAIR_FEATURES, features_status: "approved" })).toEqual(WHEELCHAIR_FEATURES);
  });
  it("the per-country extra rules (switch on) read approved features only", async () => {
    await storeOnboarding([{ category: "comfort", on: true, minYear: 2015, minSeats: 4, fuels: ["petrol", "diesel", "hybrid", "electric"], requiredFeatures: ["child_seat"] }], true);
    const pending = await carWorld({ categories: ["comfort"], features: ["child_seat"], featuresStatus: "pending" });
    const approved = await carWorld({ categories: ["comfort"], features: ["child_seat"], featuresStatus: "approved" });
    const got = await pool("comfort");
    expect(got.has(pending.memberId)).toBe(false);
    expect(got.has(approved.memberId)).toBe(true);
  });
  it("an admin assign of a wheelchair trip to a driver whose car lacks the feature is refused (409 vehicle_feature_missing)", async () => {
    const none = await carWorld({ categories: ["wheelchair"], features: null, featuresStatus: null });
    const trip = await tripOf("wheelchair");
    const res = await call(app, "POST", `/admin/trips/${trip.trip_id}/assign`, sup.headers, { expectedVersion: trip.version, driverId: none.memberId });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ reason: "vehicle_feature_missing" });
  });
});

describe("car features count only after admin approval", () => {
  it("review approved -> approved; review rejected -> rejected; admin PATCH -> approved", async () => {
    const a = await carWorld({ categories: ["economy"], features: WHEELCHAIR_FEATURES, featuresStatus: "pending", status: "pending" });
    const va = await database.db.selectFrom("vehicles").select("version").where("vehicle_id", "=", a.vehicleId).executeTakeFirstOrThrow();
    const ok = await call(app, "POST", `/admin/vehicles/${a.vehicleId}/review`, sup.headers, { expectedVersion: va.version, decision: "approved", categoryIds: ["economy"] });
    expect(ok.statusCode).toBe(200);
    expect((await database.db.selectFrom("vehicles").select("features_status" as never).where("vehicle_id", "=", a.vehicleId).executeTakeFirstOrThrow() as { features_status: string }).features_status).toBe("approved");

    const r = await carWorld({ categories: ["economy"], features: WHEELCHAIR_FEATURES, featuresStatus: "pending", status: "pending" });
    const vr = await database.db.selectFrom("vehicles").select("version").where("vehicle_id", "=", r.vehicleId).executeTakeFirstOrThrow();
    const no = await call(app, "POST", `/admin/vehicles/${r.vehicleId}/review`, sup.headers, { expectedVersion: vr.version, decision: "rejected", note: "No ramp on the photos" });
    expect(no.statusCode).toBe(200);
    expect((await database.db.selectFrom("vehicles").select("features_status" as never).where("vehicle_id", "=", r.vehicleId).executeTakeFirstOrThrow() as { features_status: string }).features_status).toBe("rejected");

    const p = await carWorld({ categories: ["economy"], features: null, featuresStatus: null });
    const vp = await database.db.selectFrom("vehicles").select("version").where("vehicle_id", "=", p.vehicleId).executeTakeFirstOrThrow();
    const patched = await call(app, "PATCH", `/admin/vehicles/${p.vehicleId}`, sup.headers, { expectedVersion: vp.version, features: WHEELCHAIR_FEATURES });
    expect(patched.statusCode).toBe(200);
    expect((await database.db.selectFrom("vehicles").select("features_status" as never).where("vehicle_id", "=", p.vehicleId).executeTakeFirstOrThrow() as { features_status: string }).features_status).toBe("approved");
  });
});
