import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { BUSY_LABEL_DEFAULTS, busyLabelProblem, busyLabelSetting } from "../../src/config/busyLabel.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, signIn, testWorld } from "../support/world.js";

/** v0.18.200 (contract.json#busyCategory): RiderAppConfig.busyLabel { on, text { sv, fr, en } } per zone. */
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));

describe("busyLabel unit", () => {
  it("defaults are the owner's: on, Upptagen / Occupé / Busy", () => {
    expect(busyLabelSetting(undefined)).toEqual({ on: true, text: { sv: "Upptagen", fr: "Occupé", en: "Busy" } });
    expect(BUSY_LABEL_DEFAULTS).toEqual(busyLabelSetting({}));
  });
  it("fills a missing language and a bad value with the default", () => {
    expect(busyLabelSetting({ busyLabel: { on: false, text: { sv: "Full", en: "", fr: 5 } } })).toEqual({ on: false, text: { sv: "Full", fr: "Occupé", en: "Busy" } });
    expect(busyLabelSetting({ busyLabel: { on: "yes" } }).on).toBe(true);
  });
  it("problems: not an object, unknown field, on not boolean, empty or too long text", () => {
    expect(busyLabelProblem({})).toBeNull();
    expect(busyLabelProblem({ busyLabel: { on: false, text: { sv: "Upptagen" } } })).toBeNull();
    expect(busyLabelProblem({ busyLabel: 1 })).toMatch(/busyLabel/);
    expect(busyLabelProblem({ busyLabel: { x: 1 } })).toMatch(/busyLabel.x/);
    expect(busyLabelProblem({ busyLabel: { on: "no" } })).toMatch(/on/);
    expect(busyLabelProblem({ busyLabel: { text: { sv: " " } } })).toMatch(/text.sv/);
    expect(busyLabelProblem({ busyLabel: { text: { en: "x".repeat(25) } } })).toMatch(/text.en/);
    expect(busyLabelProblem({ busyLabel: { text: { de: "Besetzt" } } })).toMatch(/text.de/);
  });
});

describe("busyLabel routes", () => {
  let database: TestDatabase;
  let app: FastifyInstance;
  const clock = { now: new Date("2026-12-03T12:00:00Z") };
  beforeAll(async () => {
    database = await freshDatabase();
    app = await testWorld(database.db, database.url, clock);
    const doc = { ...sample("rider_app_config") };
    delete doc.busyLabel;
    await database.db.insertInto("config_live").values([
      { doc: "rider_app_config", zone_id: "Z001", version: 1, document: JSON.stringify({ ...doc, busyLabel: { text: { sv: "Full" } } }), published_at: clock.now, published_by: null },
    ]).execute();
  });
  afterAll(async () => {
    await app.close();
    await database.drop();
  });
  it("GET /rider/config serves busyLabel complete; PUT refuses a bad one (400 invalid_document)", async () => {
    const rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
    const config = (await call(app, "GET", "/rider/config?zoneId=Z001", rider)).json();
    expect((config.document ?? config).busyLabel).toEqual({ on: true, text: { sv: "Full", fr: "Occupé", en: "Busy" } });
    const admin = await adminSession(app, database.db, "super", { now: clock.now });
    const draft = (await call(app, "GET", "/admin/config/rider_app_config?zoneId=Z001", admin.headers)).json();
    const bad = await call(app, "PUT", "/admin/config/rider_app_config", admin.headers, { expectedVersion: draft.version, zoneId: "Z001", document: { ...draft.document, busyLabel: { on: "yes" } } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().reason).toBe("invalid_document");
    const good = await call(app, "PUT", "/admin/config/rider_app_config", admin.headers, { expectedVersion: draft.version, zoneId: "Z001", document: { ...draft.document, busyLabel: { on: false, text: { sv: "Upptagen", fr: "Occupé", en: "Busy" } } } });
    expect(good.statusCode).toBe(200);
  });
});
