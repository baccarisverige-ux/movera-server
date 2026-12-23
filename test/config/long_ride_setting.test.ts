import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { longRideSettingsOf } from "../../src/trips/longRide.js";
import { liveDocument } from "../../src/config/service.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, testWorld } from "../support/world.js";

/**
 * v0.18.236 (contract.json#longRide.settings; confirmed by Fable 1 2026-12-22): only a super admin CHANGES
 * DriverAppConfig.longRide, on every way it can be written (403 super_admin_only, nothing saved); a save by another admin
 * that sends the stored values or leaves it out passes. Mode "on" is never set for a whole country.
 */
let database: TestDatabase;
let app: FastifyInstance;
let sup: Record<string, string>;
let config: Record<string, string>;
const clock = { now: new Date("2026-12-22T12:00:00Z") };
type Doc = Record<string, unknown>;
type Scope = { zoneId: string } | { country: string };
const Z1: Scope = { zoneId: "Z001" };
const SE: Scope = { country: "SE" };
const q = (s: Scope) => ("zoneId" in s ? `zoneId=${s.zoneId}` : `country=${s.country}`);
const sample = () => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/driver_app_config.json`, "utf8")) as Doc;
const URL_ = "/admin/config/driver_app_config";

const read = async (s: Scope) => (await call(app, "GET", `${URL_}?${q(s)}`, sup)).json() as { version?: number; liveVersion?: number; document?: Doc };
const put = async (who: Record<string, string>, s: Scope, change: (d: Doc) => Doc, extra: Doc = {}) => {
  const now = await read(s);
  return call(app, "PUT", URL_, who, { ...s, expectedVersion: now.version ?? 1, document: { ...change(structuredClone(now.document ?? sample())), zoneId: "zoneId" in s ? s.zoneId : `standard-${s.country}` }, ...extra });
};
const publish = async (who: Record<string, string>, s: Scope) => call(app, "POST", `${URL_}/publish`, who, { ...s, expectedVersion: (await read(s)).version });
async function set(s: Scope, longRide: Doc | undefined): Promise<number> {
  const saved = await put(sup, s, (d) => ({ ...d, ...(longRide ? { longRide } : {}) }));
  expect(saved.statusCode, saved.body).toBe(200);
  const live = await publish(sup, s);
  expect(live.statusCode, live.body).toBeLessThan(300);
  return live.json().version as number;
}
const liveMode = async (zoneId: string) => longRideSettingsOf((await liveDocument(database.db, "driver_app_config", zoneId))?.document).mode;
const refused = (res: { statusCode: number; json: () => Doc; body: string }) => expect([res.statusCode, res.json()["reason"]], res.body).toEqual([403, "super_admin_only"]);
const measure = { mode: "measure" };

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  sup = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
  config = (await adminSession(app, database.db, "config", { now: clock.now })).headers;
  await set(Z1, undefined);
  await database.db.insertInto("invoice_settings").values({ country: "SE", vat_rate_pct: 6, line_rules: JSON.stringify({ delay: { rule: "country_rate" } }), version: 1 } as never).execute();
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("who may change longRide", () => {
  it("a save by another admin that changes it: 403, nothing saved; the stored values, or left out: fine", async () => {
    await set(Z1, { mode: "measure", extraMinutes: 40 });
    const before = await read(Z1);
    refused(await put(config, Z1, (d) => ({ ...d, longRide: { mode: "on", extraMinutes: 40 } })));
    refused(await put(config, Z1, (d) => ({ ...d, longRide: { mode: "measure" } })));
    const { longRide: _l, ...without } = before.document!;
    void _l;
    refused(await put(config, Z1, () => without, { removeKeys: ["longRide"] }));
    expect(await read(Z1), "nothing saved").toEqual(before);
    // The same values in another order, or left out.
    expect((await put(config, Z1, (d) => ({ ...d, longRide: { extraMinutes: 40, mode: "measure" } }))).statusCode).toBe(200);
    const kept = await put(config, Z1, () => without);
    expect(kept.statusCode, kept.body).toBe(200);
    expect(kept.json().document.longRide).toEqual({ mode: "measure", extraMinutes: 40 });
    expect((await publish(config, Z1)).statusCode).toBeLessThan(300);
    expect(await liveMode("Z001")).toBe("measure");
  });

  it("a super admin's waiting change is not made live by another admin's publish", async () => {
    expect((await put(sup, Z1, (d) => ({ ...d, longRide: { mode: "on" } }))).statusCode).toBe(200);
    refused(await publish(config, Z1));
    expect(await liveMode("Z001")).toBe("measure");
    expect((await publish(sup, Z1)).statusCode).toBeLessThan(300);
    expect(await liveMode("Z001")).toBe("on");
  });

  it("restore of a version with another value: 403 for another admin, fine for a super admin; with the same value fine for both", async () => {
    const off = await set(Z1, { mode: "off" });
    const on = await set(Z1, { mode: "on" });
    const restore = (who: Record<string, string>, version: number, expectedVersion: number) => call(app, "POST", `${URL_}/restore`, who, { ...Z1, version, expectedVersion });
    refused(await restore(config, off, on));
    expect([await liveMode("Z001"), (await read(Z1)).liveVersion]).toEqual(["on", on]);
    const back = await restore(sup, off, on);
    expect(back.statusCode, back.body).toBeLessThan(300);
    expect(await liveMode("Z001")).toBe("off");
    const same = await restore(config, off, back.json().version as number);
    expect(same.statusCode, same.body).toBeLessThan(300);
  });

  it("a country's standard: the same rule, and a zone's copy or way back to it", async () => {
    await set(SE, measure);
    refused(await put(config, SE, (d) => ({ ...d, longRide: { mode: "off" } })));
    await set(Z1, { mode: "off" });
    // "Use the standard" would switch the zone from off to measure.
    const useStandard = async (who: Record<string, string>) => call(app, "POST", `${URL_}/use-standard`, who, { ...Z1, expectedVersion: (await read(Z1)).version });
    refused(await useStandard(config));
    expect(await liveMode("Z001")).toBe("off");
    const ok = await useStandard(sup);
    expect(ok.statusCode, ok.body).toBeLessThan(300);
    expect(await liveMode("Z001")).toBe("measure");
    // The zone's first own document by another admin (also "copy to zones" in the panel): it keeps what is live.
    refused(await put(config, Z1, (d) => ({ ...d, longRide: { mode: "off" } })));
    const own = await put(config, Z1, (d) => { const { longRide: _x, ...rest } = d; void _x; return rest; });
    expect(own.statusCode, own.body).toBe(200);
    expect(own.json().document.longRide).toEqual(measure);
    expect((await publish(config, Z1)).statusCode).toBeLessThan(300);
    expect(await liveMode("Z001")).toBe("measure");
  });
});

describe("what may be saved", () => {
  it("mode on in a country's standard: 400 invalid_document; off and measure are fine", async () => {
    const on = await put(sup, SE, (d) => ({ ...d, longRide: { mode: "on" } }));
    expect([on.statusCode, on.json().reason], on.body).toEqual([400, "invalid_document"]);
    for (const mode of ["off", "measure"]) expect((await put(sup, SE, (d) => ({ ...d, longRide: { mode } }))).statusCode).toBe(200);
  });

  it("a wrong value: 400 invalid_document, nothing saved", async () => {
    const before = await read(Z1);
    for (const longRide of [{ mode: "yes" }, { extraMinutes: 0 }, { extraKm: 501 }, { maxRaisePercent: 51 }, { maxRaisePercent: null }, { reminderMinutes: 0 }]) {
      const res = await put(sup, Z1, (d) => ({ ...d, longRide }));
      expect([res.statusCode, res.json().reason], JSON.stringify(longRide)).toEqual([400, "invalid_document"]);
    }
    expect(await read(Z1)).toEqual(before);
  });
});

describe("the VAT rule of the line for a longer ride", () => {
  const V = "/admin/invoice-settings/SE";
  const now = async () => (await call(app, "GET", V, sup)).json() as Doc;
  const save = async (change: Doc) => {
    const { country: _c, version, updatedAt: _u, ...values } = await now();
    void _c; void _u;
    return call(app, "PUT", V, sup, { ...values, ...change, expectedVersion: version, reason: "Accountant's answer" });
  };
  const rate = { rule: "country_rate" };
  it("cannot be taken away while a zone of the country has the question on; fine when none has", async () => {
    await set(Z1, { mode: "on" });
    expect((await save({ lineRules: { base: rate, delay: rate }, vatRatePct: 6 })).statusCode).toBe(200);
    const before = await now();
    for (const change of [{ lineRules: { base: rate } }, { lineRules: {} }, { vatRatePct: null }]) {
      const res = await save(change);
      expect([res.statusCode, res.json().code, res.json().reason], res.body).toEqual([400, "invalid_request", "invalid_request"]);
      expect(res.json().message).toContain("VAT rule");
    }
    expect(await now(), "nothing saved").toEqual(before);
    expect((await save({ lineRules: { base: rate, delay: { rule: "other_rate", pct: 25 } }, vatRatePct: null })).statusCode, "another rule is fine").toBe(200);
    for (const mode of ["measure", "off"]) {
      expect((await save({ lineRules: { base: rate, delay: rate }, vatRatePct: 6 })).statusCode).toBe(200);
      await set(Z1, { mode });
      expect((await save({ lineRules: { base: rate } })).statusCode, mode).toBe(200);
    }
  });

  it("mode on without it: 400 on a save, a publish of a waiting draft and a restore; measure needs none", async () => {
    const rules = (line_rules: Doc, vat_rate_pct: number | null = 6) => database.db.updateTable("invoice_settings").set({ line_rules: JSON.stringify(line_rules), vat_rate_pct } as never).where("country", "=", "SE").execute();
    await rules({ delay: rate });
    const on = await set(Z1, { mode: "on" });
    const off = await set(Z1, { mode: "off" });
    expect((await put(sup, Z1, (d) => ({ ...d, longRide: { mode: "on" } }))).statusCode).toBe(200); // waits as a draft
    const no = (res: { statusCode: number; json: () => Doc; body: string }) => expect([res.statusCode, res.json()["reason"], String(res.json()["message"]).includes("VAT rule")], res.body).toEqual([400, "invalid_document", true]);
    for (const [r, pct] of [[{}, 6], [{ delay: rate }, null]] as const) {
      await rules(r, pct);
      no(await publish(sup, Z1));
      no(await put(sup, Z1, (d) => ({ ...d, longRide: { mode: "on", extraMinutes: 50 } })));
      no(await call(app, "POST", `${URL_}/restore`, sup, { ...Z1, version: on, expectedVersion: off }));
      expect([await liveMode("Z001"), (await read(Z1)).liveVersion]).toEqual(["off", off]);
    }
    await database.db.deleteFrom("invoice_settings").where("country", "=", "SE").execute();
    no(await publish(sup, Z1));
    await set(Z1, { mode: "measure" });
  });
});

describe("car types that are never asked (v0.18.245)", () => {
  const country = (c: string) => database.db.updateTable("zones").set({ country: c }).where("zone_id", "=", "Z001").execute();
  const settings = (c: string) => database.db.insertInto("invoice_settings").values({ country: c, vat_rate_pct: 10, line_rules: JSON.stringify({ delay: { rule: "country_rate" } }), version: 1 } as never).onConflict((o) => o.column("country").doNothing()).execute();
  const refusedDocument = (res: { statusCode: number; json: () => Doc; body: string }, word: string) => {
    expect([res.statusCode, res.json()["code"], res.json()["reason"]], res.body).toEqual([400, "invalid_request", "invalid_document"]);
    expect(String(res.json()["message"])).toContain(word);
  };
  const save = (longRide: Doc) => put(sup, Z1, (d) => ({ ...d, longRide }));

  it("an unknown car type is refused in every mode, a known one is saved; no zone but a French one needs the list", async () => {
    await settings("SE");
    await set(Z1, { mode: "off" });
    const before = await read(Z1);
    for (const mode of ["off", "measure", "on"]) refusedDocument(await save({ mode, neverCategories: ["economy", "no_such_type"] }), "does not exist");
    expect(await read(Z1), "nothing saved").toEqual(before);
    await set(Z1, { mode: "on", neverCategories: ["economy"] });
    await set(Z1, { mode: "on" });
    expect(await liveMode("Z001")).toBe("on");
  });

  it("a French zone: on is refused until the list is filled in, empty on purpose is fine; measure needs none", async () => {
    await set(Z1, { mode: "off" });
    await settings("FR");
    await country("FR");
    try {
      const french = (longRide: Doc) => put(sup, Z1, (d) => ({ ...d, country: "FR", longRide }));
      refusedDocument(await french({ mode: "on" }), "France");
      expect((await french({ mode: "measure" })).statusCode).toBe(200);
      const saved = await french({ mode: "on", neverCategories: [] });
      expect(saved.statusCode, saved.body).toBe(200);
      expect((await publish(sup, Z1)).statusCode).toBeLessThan(300);
      expect(await liveMode("Z001")).toBe("on");
    } finally {
      await country("SE");
    }
  });
});
