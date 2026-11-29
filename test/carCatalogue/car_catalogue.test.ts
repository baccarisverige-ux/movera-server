import type { FastifyInstance } from "fastify";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { CAR_CATALOGUE_DIR, loadCarCatalogue, seedCarCatalogue } from "../../src/carCatalogue/seed.js";
import { slug } from "../../src/carCatalogue/names.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { signup } from "../support/seed.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * v0.18.178 (contract.json#carCatalogue; Rules plan/PLAN-0.18.178-car-catalogue.md §7 + GM conditions 3, 4, 6): the boot
 * seed (40 makes / 317 models, insert-only, admin rename + hide survive a re-seed), stable slug ids, the driver read
 * (hidden rows out, ETag/304), POST /driver/vehicles with and without ids, the admin add / rename / hide (409 for an
 * existing make, hidden included; a rename keeps the strings stored on cars; no DELETE route) and the admin hand edit
 * that clears make_id / model_id.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-11-28T10:00:00Z") };
let admin: { headers: Record<string, string>; adminId: string };
let me: Record<string, string>;
const db = () => database.db;
const fx = JSON.parse(readFileSync(new URL("../../contracts/fixtures/car_catalogue.json", import.meta.url), "utf8"));
const car = (plate: string, extra: Record<string, unknown> = {}) => ({ make: "Volvo", model: "V60", color: "Black", seats: 4, year: 2022, plate, fuel: "hybrid", ...extra });
const stored = (plate: string) => db().selectFrom("vehicles").select(["vehicle_id", "make", "model", "make_id", "model_id", "version"]).where("plate", "=", plate).executeTakeFirstOrThrow();

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  admin = await adminSession(app, database.db, "super", { now: clock.now });
  me = (await signIn(app, TEST_PHONES[0]!, "driver")).headers;
  await call(app, "PUT", "/driver/country", me, { country: "SE" });
  await call(app, "POST", "/driver/onboarding", me, signup({ firstName: "Ana", lastName: "Berg", dateOfBirth: "1985-03-12", email: "ana@example.se", country: "SE", cityId: "stockholm_lan", language: "sv", accountType: "fleet", termsAccepted: true, company: { name: "Berg Taxi AB", orgNumber: "556677-8899", address: "Storgatan 1" } }));
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("v0.18.178 car catalogue seed", () => {
  it("before the seed the driver catalogue is empty; the seed inserts 40 makes / 317 models; a second run is skipped", async () => {
    expect((await call(app, "GET", "/driver/car-catalogue", me)).json().makes).toEqual([]);
    const first = await seedCarCatalogue(db());
    expect(first).toMatchObject({ skipped: false, makes: 40, models: 317 });
    expect(Number((await db().selectFrom("car_models").select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirstOrThrow()).n)).toBe(317);
    expect((await seedCarCatalogue(db())).skipped).toBe(true);
  });
  it("ids are fixed in the file and equal slug(); fixture slug cases hold", () => {
    const { makes } = loadCarCatalogue();
    for (const m of makes) {
      expect(m.makeId).toBe(slug(m.name));
      for (const d of m.models) expect(d.modelId).toBe(`${m.makeId}.${slug(d.name)}`);
    }
    for (const [name, want] of fx.slugCases as Array<[string, string]>) expect(slug(name)).toBe(want);
    expect(makes.find((m) => m.name === "Škoda")?.makeId).toBe("skoda");
  });
  it("a re-seed (new manifest) never un-hides or renames an admin-edited row and keeps the ids (GM 3/4)", async () => {
    await db().updateTable("car_makes").set({ name: "VW", hidden: true }).where("make_id", "=", "volkswagen").execute();
    await db().updateTable("car_models").set({ name: "Golf Variant", hidden: true }).where("model_id", "=", "volkswagen.golf").execute();
    // A v2 data set: same rows plus one new model; a different manifest hash, so the seed runs again.
    const dir = mkdtempSync(join(tmpdir(), "cars-"));
    const seed = JSON.parse(readFileSync(new URL("seed-v1.json", CAR_CATALOGUE_DIR), "utf8"));
    seed.makes.find((m: { makeId: string }) => m.makeId === "volvo").models.push({ modelId: "volvo.ex90", name: "EX90" });
    seed.makes.find((m: { makeId: string }) => m.makeId === "volvo").models = seed.makes.find((m: { makeId: string }) => m.makeId === "volvo").models.filter((x: { modelId: string }, i: number, a: Array<{ modelId: string }>) => a.findIndex((y) => y.modelId === x.modelId) === i);
    const models = seed.makes.reduce((n: number, m: { models: unknown[] }) => n + m.models.length, 0);
    const body = JSON.stringify(seed);
    writeFileSync(join(dir, "seed-v2.json"), body);
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ files: { "seed-v2.json": createHash("sha256").update(body).digest("hex") }, makes: 40, models }));
    const again = await seedCarCatalogue(db(), pathToFileURL(dir + "/"));
    expect(again.skipped).toBe(false);
    expect(await db().selectFrom("car_makes").select(["name", "hidden"]).where("make_id", "=", "volkswagen").executeTakeFirstOrThrow()).toEqual({ name: "VW", hidden: true });
    expect(await db().selectFrom("car_models").select(["name", "hidden"]).where("model_id", "=", "volkswagen.golf").executeTakeFirstOrThrow()).toEqual({ name: "Golf Variant", hidden: true });
    expect(await db().selectFrom("car_models").select("model_id").where("make_id", "=", "volvo").where("name", "ilike", "EX90").execute()).toHaveLength(1);
    await db().updateTable("car_makes").set({ name: "Volkswagen", hidden: false }).where("make_id", "=", "volkswagen").execute();
    await db().updateTable("car_models").set({ name: "Golf", hidden: false }).where("model_id", "=", "volkswagen.golf").execute();
  });
  it("a wrong checksum or count throws", () => {
    const dir = mkdtempSync(join(tmpdir(), "cars-bad-"));
    copyFileSync(new URL("seed-v1.json", CAR_CATALOGUE_DIR), join(dir, "seed-v1.json"));
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ files: { "seed-v1.json": "0".repeat(64) }, makes: 40, models: 317 }));
    expect(() => loadCarCatalogue(pathToFileURL(dir + "/"))).toThrow(/checksum/);
  });
});

describe("v0.18.178 driver catalogue + vehicles", () => {
  it("driver read: visible rows by name, attribution, ETag then 304; hidden rows out", async () => {
    const res = await call(app, "GET", "/driver/car-catalogue", me);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.attribution).toContain("CC BY 4.0");
    expect(body.makes[0].name).toBe("Alfa Romeo");
    expect(body.makes.find((m: { makeId: string }) => m.makeId === "skoda").name).toBe("Škoda");
    const etag = res.headers["etag"] as string;
    expect(etag).toBe(`"${body.version}"`);
    expect((await app.inject({ method: "GET", url: "/api/v1/driver/car-catalogue", headers: { ...me, "if-none-match": etag } })).statusCode).toBe(304);
    await db().updateTable("car_makes").set({ hidden: true, updated_at: new Date(Date.now() + 3_600_000) }).where("make_id", "=", "ssangyong").execute();
    const after = (await call(app, "GET", "/driver/car-catalogue", me)).json();
    expect(after.makes.map((m: { makeId: string }) => m.makeId)).not.toContain("ssangyong");
    expect(after.version).toBeGreaterThan(body.version);
  });
  it("picked from the list: the catalogue names are stored with the ids", async () => {
    const res = await call(app, "POST", "/driver/vehicles", me, car("CC 101", fx.vehicleCases[0].request));
    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    expect(res.json()).toMatchObject(fx.vehicleCases[0].stored);
    expect(await stored("CC 101")).toMatchObject({ make: "Volkswagen", model: "Golf", make_id: "volkswagen", model_id: "volkswagen.golf" });
  });
  it("typed by hand (Annat): stored as typed (trimmed), ids null; never refused because not in the list", async () => {
    const res = await call(app, "POST", "/driver/vehicles", me, car("CC 102", { make: " Zeekr ", model: "001" }));
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ make: "Zeekr", model: "001", makeId: null, modelId: null });
  });
  it("unknown makeId 400 unknown_make; a model of another make 400 unknown_model; a hidden id is still accepted", async () => {
    expect((await call(app, "POST", "/driver/vehicles", me, car("CC 103", fx.vehicleCases[2].request))).json()).toMatchObject({ code: "invalid_request", reason: "unknown_make" });
    expect((await call(app, "POST", "/driver/vehicles", me, car("CC 104", fx.vehicleCases[3].request))).json()).toMatchObject({ code: "invalid_request", reason: "unknown_model" });
    const hidden = await call(app, "POST", "/driver/vehicles", me, car("CC 105", { make: "SsangYong", model: "x", makeId: "ssangyong" }));
    expect(hidden.statusCode).toBe(201);
    expect(hidden.json()).toMatchObject({ makeId: "ssangyong", modelId: null });
  });
});

describe("v0.18.178 admin catalogue", () => {
  const post = (url: string, body: unknown) => call(app, "POST", url, admin.headers, body);
  const patch = (url: string, body: unknown) => call(app, "PATCH", url, admin.headers, body);
  it("lists hidden rows with source; adds a make and a model (audit); no DELETE route", async () => {
    const list = (await call(app, "GET", "/admin/car-catalogue", admin.headers)).json();
    expect(list.makes.find((m: { makeId: string }) => m.makeId === "ssangyong")).toMatchObject({ hidden: true, source: "eea" });
    const made = await post("/admin/car-catalogue/makes", { name: "Zeekr" });
    expect(made.statusCode, JSON.stringify(made.json())).toBe(201);
    expect(made.json()).toMatchObject({ name: "Zeekr", source: "admin", hidden: false, models: [] });
    expect(made.json().makeId).toMatch(/^a-[0-9a-f-]{36}$/);
    const model = await post(`/admin/car-catalogue/makes/${made.json().makeId}/models`, { name: "001" });
    expect(model.statusCode).toBe(201);
    expect((await call(app, "GET", "/driver/car-catalogue", me)).json().makes.find((m: { name: string }) => m.name === "Zeekr").models).toEqual([{ modelId: model.json().modelId, name: "001" }]);
    const audit = await db().selectFrom("admin_audit").select("action").where("action", "like", "car_catalogue.%").execute();
    expect(audit.map((a) => a.action).sort()).toEqual(["car_catalogue.add_make", "car_catalogue.add_model"]);
    expect((await call(app, "DELETE", "/admin/car-catalogue/makes/zeekr", admin.headers)).statusCode).toBe(404);
  });
  it("adding a make that exists (case/accent-insensitive), a hidden one included, is 409 make_exists with its id; same for a model", async () => {
    expect((await post("/admin/car-catalogue/makes", { name: "skoda" })).json()).toMatchObject({ code: "conflict", reason: "make_exists", details: ["skoda", "shown"] });
    expect((await post("/admin/car-catalogue/makes", { name: "SSANGYONG" })).json()).toMatchObject({ reason: "make_exists", details: ["ssangyong", "hidden"] });
    expect((await post("/admin/car-catalogue/makes/volvo/models", { name: "xc60" })).json()).toMatchObject({ reason: "model_exists", details: ["volvo.xc60", "shown"] });
    expect(await db().selectFrom("car_makes").select("make_id").where("name_key", "=", "skoda").execute()).toHaveLength(1);
  });
  it("hide and show; a rename keeps the strings already stored on cars", async () => {
    expect((await patch("/admin/car-catalogue/makes/ssangyong", { hidden: false })).json()).toMatchObject({ hidden: false });
    const renamed = await patch("/admin/car-catalogue/makes/volkswagen", { name: "VW" });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ makeId: "volkswagen", name: "VW" });
    expect(await stored("CC 101")).toMatchObject({ make: "Volkswagen", make_id: "volkswagen" });
    expect((await patch("/admin/car-catalogue/models/volkswagen.golf", { name: "Golf 8", hidden: true })).json()).toMatchObject({ modelId: "volkswagen.golf", name: "Golf 8", hidden: true });
    expect(await stored("CC 101")).toMatchObject({ model: "Golf" });
    expect((await patch("/admin/car-catalogue/makes/volkswagen", { name: "Volvo" })).json()).toMatchObject({ reason: "make_exists" });
    await patch("/admin/car-catalogue/makes/volkswagen", { name: "Volkswagen" });
    await patch("/admin/car-catalogue/models/volkswagen.golf", { name: "Golf", hidden: false });
  });
  it("a viewer cannot edit (vehicles.edit) but reads (drivers.read)", async () => {
    const viewer = await adminSession(app, db(), "viewer", { now: clock.now });
    expect((await call(app, "GET", "/admin/car-catalogue", viewer.headers)).statusCode).toBe(200);
    expect((await call(app, "POST", "/admin/car-catalogue/makes", viewer.headers, { name: "Lada" })).json()).toMatchObject({ reason: "missing_permission" });
  });
  it("admin hand edit of make clears make_id AND model_id; of model alone clears model_id; ids sent set the names (GM 6c)", async () => {
    await call(app, "POST", "/driver/vehicles", me, car("CC 201", { makeId: "volvo", modelId: "volvo.xc60", make: "Volvo", model: "XC60" }));
    let v = await stored("CC 201");
    expect(v).toMatchObject({ make_id: "volvo", model_id: "volvo.xc60" });
    expect((await patch(`/admin/vehicles/${v.vehicle_id}`, { expectedVersion: v.version, model: "XC60 Recharge" })).statusCode).toBe(200);
    v = await stored("CC 201");
    expect(v).toMatchObject({ model: "XC60 Recharge", make_id: "volvo", model_id: null });
    expect((await patch(`/admin/vehicles/${v.vehicle_id}`, { expectedVersion: v.version, makeId: "volvo", modelId: "volvo.xc60" })).statusCode).toBe(200);
    v = await stored("CC 201");
    expect(v).toMatchObject({ make: "Volvo", model: "XC60", model_id: "volvo.xc60" });
    expect((await patch(`/admin/vehicles/${v.vehicle_id}`, { expectedVersion: v.version, make: "Volvo Cars" })).statusCode).toBe(200);
    expect(await stored("CC 201")).toMatchObject({ make: "Volvo Cars", model: "XC60", make_id: null, model_id: null });
  });
});
