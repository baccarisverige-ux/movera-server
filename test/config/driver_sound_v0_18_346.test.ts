import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { DRIVER_SOUND_DEFAULTS, driverSoundOf, driverSoundOrderProblem, driverSoundProblem } from "../../src/config/driverSound.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * Contract v0.18.346 (contract.json#driverSound; SOUND-VOICE-ACCESSIBILITY, owner 2026-12-30): CountryRules.driverSound,
 * the start values of the driver app's Sound & voice and Accessibility switches, saved and published per country like
 * CountryRules.chat and served complete in GET /driver/config. Rule 36: fails on main — GET /driver/config serves no
 * driverSound and a bad driverSound is saved.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-30T12:00:00Z") };
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8")) as Record<string, unknown> & { tips?: unknown; raiseSteps?: unknown; driverBonus?: unknown };
const rules = (driverSound: unknown) => {
  const r = sample("rider_app_config"), d = sample("driver_app_config");
  return { version: 1, publishedAt: clock.now.toISOString(), country: "SE", currency: "SEK", tips: r.tips ?? [], raiseSteps: r.raiseSteps ?? [], driverBonus: d.driverBonus ?? {}, ...(driverSound === undefined ? {} : { driverSound }) };
};
const START = { tripVoice: true, offerSoundStart: "movera", tripEvents: true, deviceIssues: true, batteryWarnFirst: 25, batteryWarnSecond: 15, batteryWarnCritical: 5, navigationVoice: false, navigationLower: false, alwaysPlayRequests: true, flash: false, torch: true, vibrate: true, volume: 0.7 };

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  for (const doc of ["driver_app_config", "rider_app_config"]) {
    await database.db.insertInto("config_live").values({ doc: doc as never, zone_id: "Z001", version: 1, document: JSON.stringify(sample(doc)), published_at: clock.now, published_by: null }).execute();
  }
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("driver sounds start values (v0.18.346)", () => {
  it("the start values are the owner's (plan 4a) and the contract's configDefaults.driverSound", () => {
    expect(DRIVER_SOUND_DEFAULTS).toEqual(START);
    const contract = JSON.parse(readFileSync(`${CONTRACTS_DIR}/contract.json`, "utf8")) as { configDefaults: { driverSound: unknown } };
    expect(contract.configDefaults.driverSound).toEqual(START);
  });

  it("served complete: missing or bad stored values read as the start value, field by field", () => {
    expect(driverSoundOf(undefined)).toEqual(START);
    expect(driverSoundOf({ driverSound: "loud" })).toEqual(START);
    expect(driverSoundOf({ driverSound: { tripVoice: false, volume: 0.4, flash: true } })).toEqual({ ...START, tripVoice: false, volume: 0.4, flash: true });
    expect(driverSoundOf({ driverSound: { voiceId: "robot", tripVoice: "on", volume: 2, flash: "yes", vibrate: false } })).toEqual({ ...START, vibrate: false });
  });

  it("the check: every key optional, no other key, switches true / false (tripVoice too), volume 0 to 1; voiceId (the old draft) is not a field", () => {
    expect(driverSoundProblem({})).toBeNull();
    expect(driverSoundProblem({ driverSound: {} })).toBeNull();
    expect(driverSoundProblem({ driverSound: { ...START, tripVoice: false, volume: 0 } })).toBeNull();
    expect(driverSoundProblem({ driverSound: { volume: 1 } })).toBeNull();
    expect(driverSoundProblem({ driverSound: null })).toBe("driverSound must be an object");
    expect(driverSoundProblem({ driverSound: { hearing: "deaf" } })).toBe("driverSound.hearing is not a field");
    expect(driverSoundProblem({ driverSound: { voiceId: "clear" } })).toBe("driverSound.voiceId is not a field");
    expect(driverSoundProblem({ driverSound: { tripVoice: "yes" } })).toBe("driverSound.tripVoice must be true or false");
    // The 11 offer sounds (owner ~19:20 UTC 30 Dec).
    for (const id of ["movera", "sonar", "echo", "hop", "twin", "ladder", "blip", "signal", "glide", "knock", "wave"]) expect(driverSoundProblem({ driverSound: { offerSoundStart: id } }), id).toBeNull();
    expect(driverSoundProblem({ driverSound: { offerSoundStart: "chord" } })).toBe("driverSound.offerSoundStart must be one of movera, sonar, echo, hop, twin, ladder, blip, signal, glide, knock, wave");
    expect(driverSoundOf({ driverSound: { offerSoundStart: "glide" } })).toEqual({ ...START, offerSoundStart: "glide" });
    expect(driverSoundOf({ driverSound: { offerSoundStart: "drop" } })).toEqual(START);
    expect(driverSoundProblem({ driverSound: { volume: 1.01 } })).toBe("driverSound.volume must be a number from 0 to 1");
    expect(driverSoundProblem({ driverSound: { volume: -0.1 } })).toBe("driverSound.volume must be a number from 0 to 1");
    expect(driverSoundProblem({ driverSound: { torch: "on" } })).toBe("driverSound.torch must be true or false");
  });

  it("battery levels (owner Q5+): whole numbers in range, critical < second < first after missing keys take their start value", () => {
    expect(driverSoundProblem({ driverSound: { batteryWarnFirst: 50, batteryWarnSecond: 5, batteryWarnCritical: 1 } })).toBeNull();
    expect(driverSoundProblem({ driverSound: { batteryWarnFirst: 51 } })).toBe("driverSound.batteryWarnFirst must be a whole number from 5 to 50");
    expect(driverSoundProblem({ driverSound: { batteryWarnSecond: 4 } })).toBe("driverSound.batteryWarnSecond must be a whole number from 5 to 50");
    expect(driverSoundProblem({ driverSound: { batteryWarnSecond: 12.5 } })).toBe("driverSound.batteryWarnSecond must be a whole number from 5 to 50");
    expect(driverSoundProblem({ driverSound: { batteryWarnCritical: 0 } })).toBe("driverSound.batteryWarnCritical must be a whole number from 1 to 20");
    expect(driverSoundProblem({ driverSound: { batteryWarnCritical: 21 } })).toBe("driverSound.batteryWarnCritical must be a whole number from 1 to 20");
    expect(driverSoundOrderProblem({})).toBeNull();
    expect(driverSoundOrderProblem({ driverSound: {} })).toBeNull();
    expect(driverSoundOrderProblem({ driverSound: { batteryWarnFirst: 30, batteryWarnSecond: 20, batteryWarnCritical: 10 } })).toBeNull();
    // Missing keys are their start values: second 30 against first 25 is out of order.
    expect(driverSoundOrderProblem({ driverSound: { batteryWarnSecond: 30 } })?.details).toEqual(["batteryWarnFirst=25", "batteryWarnSecond=30", "batteryWarnCritical=5"]);
    expect(driverSoundOrderProblem({ driverSound: { batteryWarnFirst: 20, batteryWarnSecond: 20 } })).not.toBeNull();
    expect(driverSoundOrderProblem({ driverSound: { batteryWarnCritical: 15 } })).not.toBeNull();
    // Not valid on its own: driverSoundProblem answers, the order check stays quiet.
    expect(driverSoundOrderProblem({ driverSound: { batteryWarnFirst: 99 } })).toBeNull();
    // Served: valid each, three out of order → the three start values; one out of range → that one's start value.
    expect(driverSoundOf({ driverSound: { batteryWarnFirst: 30, batteryWarnSecond: 20, batteryWarnCritical: 10 } })).toEqual({ ...START, batteryWarnFirst: 30, batteryWarnSecond: 20, batteryWarnCritical: 10 });
    expect(driverSoundOf({ driverSound: { batteryWarnFirst: 10, batteryWarnSecond: 20, batteryWarnCritical: 3 } })).toEqual(START);
    expect(driverSoundOf({ driverSound: { batteryWarnFirst: 40, batteryWarnCritical: 99 } })).toEqual({ ...START, batteryWarnFirst: 40 });
  });

  it("GET /driver/config: nothing saved → the start values; the rider app gets none", async () => {
    const driver = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
    const got = await call(app, "GET", "/driver/config?zoneId=Z001", driver);
    expect(got.statusCode).toBe(200);
    expect(got.json().driverSound).toEqual(START);
    const rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
    expect((await call(app, "GET", "/rider/config?zoneId=Z001", rider)).json().driverSound).toBeUndefined();
  });

  it("PUT country_rules: a bad driverSound is 400 invalid_document and nothing is saved", async () => {
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    for (const bad of [true, "loud", { voiceId: "clear" }, { tripVoice: 1 }, { offerSoundStart: "tap" }, { volume: 1.5 }, { volume: "0.7" }, { flash: 1 }, { hearing: "deaf" }, { batteryWarnFirst: 60 }, { batteryWarnCritical: 2.5 }]) {
      const res = await call(app, "PUT", "/admin/config/country_rules", admin, { expectedVersion: 1, country: "SE", document: rules(bad) });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json()).toMatchObject({ code: "invalid_request", reason: "invalid_document" });
    }
  });

  it("PUT country_rules: battery levels out of order are 400 invalid_request reason battery_warn_order, nothing saved", async () => {
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    for (const bad of [{ batteryWarnSecond: 30 }, { batteryWarnFirst: 20, batteryWarnSecond: 20 }, { batteryWarnCritical: 16 }]) {
      const res = await call(app, "PUT", "/admin/config/country_rules", admin, { expectedVersion: 1, country: "SE", document: rules(bad) });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json()).toMatchObject({ code: "invalid_request", reason: "battery_warn_order" });
    }
  });

  it("saved and published per country (settings.edit / settings.publish): the driver gets the country's values, the rest stay start values", async () => {
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    const saved = await call(app, "PUT", "/admin/config/country_rules", admin, { expectedVersion: 1, country: "SE", document: rules({ tripVoice: false, offerSoundStart: "knock", volume: 0.5, flash: true, navigationVoice: true, batteryWarnFirst: 30, batteryWarnCritical: 8 }) });
    expect(saved.statusCode, saved.body).toBe(200);
    const driver = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
    // A draft is not served.
    expect((await call(app, "GET", "/driver/config?zoneId=Z001", driver)).json().driverSound).toEqual(START);
    const published = await call(app, "POST", "/admin/config/country_rules/publish", admin, { country: "SE", expectedVersion: saved.json().version });
    expect(published.statusCode, published.body).toBeLessThan(300);
    const got = await call(app, "GET", "/driver/config?zoneId=Z001", driver);
    expect(got.statusCode).toBe(200);
    expect(got.json().driverSound).toEqual({ ...START, tripVoice: false, offerSoundStart: "knock", volume: 0.5, flash: true, navigationVoice: true, batteryWarnFirst: 30, batteryWarnCritical: 8 });
  });

  it("a stored bad value (an older save) is served as the start value, never refused to the app", async () => {
    await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "Z001", version: 50, document: JSON.stringify({ country: "SE", driverSound: { voiceId: "robot", tripVoice: "no", volume: 9, vibrate: false } }), published_at: clock.now, published_by: null }).execute();
    const driver = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
    const got = await call(app, "GET", "/driver/config?zoneId=Z001", driver);
    expect(got.statusCode).toBe(200);
    expect(got.json().driverSound).toEqual({ ...START, vibrate: false });
  });
});
