import { readFileSync } from "node:fs";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sampleForZone } from "../../src/config/seedConfig.js";
import { tipAmountsFor } from "../../src/trips/finish.js";
import { effectiveWaiting, waitingExtrasOf } from "../../src/trips/waitingRules.js";
import { Sim, type Admin, type Json } from "../e2e/harness.js";

/**
 * TEN OF TEN, point 5: the server refuses what the admin page refuses for the tip buttons, the raise-offer steps and the
 * extra waiting rules, on save, publish and restore, per zone and for a country's standard. What is live already may
 * stay. The numbers are written out a second time here, as the page's own functions gave them (admin
 * webapp/src/config/countrySettings.ts listIssues, webapp/src/dispatch/offers.ts overrideIssues).
 */
const ZONES = [
  { zoneId: "Z001", country: "SE", currency: "SEK", unit: 100, tip: 100_000, raise: 50_000, tipWords: "1000 SEK", raiseWords: "500 SEK" },
  { zoneId: "FR-PC", country: "FR", currency: "EUR", unit: 100, tip: 9_500, raise: 4_750, tipWords: "95 EUR", raiseWords: "47.5 EUR" },
  { zoneId: "TN-TC", country: "TN", currency: "TND", unit: 1000, tip: 300_000, raise: 150_000, tipWords: "300 TND", raiseWords: "150 TND" },
] as const;

type Scope = { zoneId: string } | { country: string };
type Doc = "country_rules" | "rider_app_config" | "driver_app_config";
let sim: Sim;
let owner: Admin;

const query = (scope: Scope) => ("zoneId" in scope ? `zoneId=${scope.zoneId}` : `country=${scope.country}`);
const keyOf = (scope: Scope) => ("zoneId" in scope ? scope.zoneId : `standard-${scope.country}`);
const read = async (doc: Doc, scope: Scope): Promise<{ version: number; liveVersion: number; document: Json }> => {
  const res = await owner.get(`/admin/config/${doc}?${query(scope)}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { version: res.body["version"] as number, liveVersion: res.body["liveVersion"] as number, document: res.body["document"] as Json };
};
const save = async (doc: Doc, scope: Scope, change: (document: Json) => void) => {
  const { version, document } = await read(doc, scope);
  change(document);
  return owner.put(`/admin/config/${doc}`, { expectedVersion: version, ...scope, document });
};
const publish = async (doc: Doc, scope: Scope) => owner.post(`/admin/config/${doc}/publish`, { ...scope, expectedVersion: (await read(doc, scope)).version });
const mustPublish = async (doc: Doc, scope: Scope, change: (document: Json) => void) => {
  const saved = await save(doc, scope, change);
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  const done = await publish(doc, scope);
  expect(done.status, JSON.stringify(done.body)).toBe(200);
};
const live = async (doc: Doc, scope: Scope): Promise<Json> => (await sim.db.selectFrom("config_live").select("document").where("doc", "=", doc).where("zone_id", "=", keyOf(scope)).executeTakeFirstOrThrow()).document as Json;
/** Written straight into the store: saved before the limit existed. */
const store = async (table: "config_live" | "config_drafts" | "config_history", doc: Doc, scope: Scope, change: (document: Json) => void, version?: number) => {
  const rows = (await sql<{ document: Json; version: number }>`SELECT document, version FROM ${sql.table(table)} WHERE doc = ${doc} AND zone_id = ${keyOf(scope)} ORDER BY version DESC`.execute(sim.db)).rows;
  const row = version === undefined ? rows[0] : rows.find((r) => r.version === version);
  if (row === undefined) return;
  const document = structuredClone(row.document);
  change(document);
  await sql`UPDATE ${sql.table(table)} SET document = ${JSON.stringify(document)}::jsonb WHERE doc = ${doc} AND zone_id = ${keyOf(scope)} AND version = ${row.version}`.execute(sim.db);
};
const refused = (res: { status: number; body: Json }, text: string) => {
  expect(res.status, `${text}: ${JSON.stringify(res.body).slice(0, 200)}`).toBe(400);
  expect(res.body["reason"]).toBe("invalid_document");
  expect(res.body["message"]).toContain(text);
};

beforeAll(async () => {
  sim = await Sim.start();
  owner = await sim.owner();
  // The test server has no Tunisian settings, and zones without their own rules: each zone gets both app documents and its rules.
  const sample = (name: string) => JSON.parse(readFileSync(new URL(`../../contracts/fixtures/config/${name}.json`, import.meta.url), "utf8")) as Json;
  for (const { zoneId, country, currency } of ZONES) {
    const zone = { zoneId, currency, country, timeZone: { SE: "Europe/Stockholm", FR: "Europe/Paris", TN: "Africa/Tunis" }[country] };
    const scopes: [Scope, string][] = [[{ country }, `standard-${country}`], [{ zoneId }, zoneId]];
    for (const [scope, key] of scopes) {
      const [rider, driver] = ["rider_app_config", "driver_app_config"].map((name) => sampleForZone(sample(name), { ...zone, zoneId: key })) as [Json, Json];
      const rules = { version: 1, publishedAt: "2026-10-27T10:00:00.000Z", country, currency, tips: rider["tips"], raiseSteps: rider["raiseSteps"], driverBonus: driver["driverBonus"] };
      for (const [doc, document] of [["rider_app_config", rider], ["driver_app_config", driver], ["country_rules", rules]] as const) {
        const first = await owner.get(`/admin/config/${doc}?${query(scope)}`);
        if (first.status === 200 && first.body["usesStandard"] !== true && (first.body["liveVersion"] as number) > 0) continue;
        const saved = await owner.put(`/admin/config/${doc}`, { ...scope, expectedVersion: (first.body["version"] as number | undefined) ?? 1, document });
        expect(saved.status, `${doc} ${key} ${JSON.stringify(saved.body).slice(0, 300)}`).toBe(200);
        const done = await owner.post(`/admin/config/${doc}/publish`, { ...scope, expectedVersion: saved.body["version"] });
        expect(done.status, `${doc} ${key} ${JSON.stringify(done.body).slice(0, 300)}`).toBe(200);
      }
    }
  }
}, 90_000);
afterAll(async () => {
  await sim?.stop();
});

describe.each(ZONES)("tip buttons and raise steps in $currency", ({ zoneId, country, currency, tip, raise, tipWords, raiseWords }) => {
  const option = (amountMinor: number, enabled = true) => ({ amount: { amountMinor, currency }, enabled });
  const LISTS = [
    { key: "tips", max: tip, words: tipWords },
    { key: "raiseSteps", max: raise, words: raiseWords },
  ] as const;
  const scopes: Scope[] = [{ zoneId }, { country }];

  it("exactly at the highest amount, and eight of them, is saved and published; the rider document follows", async () => {
    for (const scope of scopes) {
      await mustPublish("country_rules", scope, (document) => {
        for (const { key, max } of LISTS) document[key] = [1, 2, 3, 4, 5, 6, 7].map((n) => option(n * 10)).concat(option(max));
      });
      expect((await live("rider_app_config", scope))["tips"].at(-1).amount.amountMinor).toBe(tip);
    }
  });

  it("one minor unit above, 0, below 0, nine amounts and the same amount twice are refused, and nothing is stored", async () => {
    for (const scope of scopes) {
      const before = await read("country_rules", scope);
      for (const { key, max, words } of LISTS) {
        refused(await save("country_rules", scope, (document) => void (document[key] = [option(50), option(max + 1)])), `${key}.1.amount: can be at most ${words}`);
        refused(await save("country_rules", scope, (document) => void (document[key] = [option(50), option(max + 1, false)])), `${key}.1.amount: can be at most ${words}`);
        for (const amount of [0, -100]) refused(await save("country_rules", scope, (document) => void (document[key] = [option(amount)])), `${key}.0.amount: must be above 0`);
        refused(await save("country_rules", scope, (document) => void (document[key] = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => option(n * 10)))), `${key}: at most 8 amounts`);
        refused(await save("country_rules", scope, (document) => void (document[key] = [option(50), option(50)])), `${key}: two active amounts are the same`);
      }
      expect(await read("country_rules", scope)).toEqual(before);
    }
  });

  it("the same amount twice with one switched off, and no amounts at all, are fine, as on the page", async () => {
    expect((await save("country_rules", { zoneId }, (document) => void (document["tips"] = [option(50), option(50, false)]))).status).toBe(200);
    await mustPublish("country_rules", { zoneId }, (document) => void (document["tips"] = []));
    await mustPublish("country_rules", { zoneId }, (document) => void (document["tips"] = [option(50), option(60)]));
  });

  it("a too high amount in an old draft is refused on publish, and in an old version on restore", async () => {
    const scope = { zoneId };
    expect((await save("country_rules", scope, (document) => void (document["tips"] = [option(50)]))).status).toBe(200);
    const before = await live("country_rules", scope);
    await store("config_drafts", "country_rules", scope, (document) => void (document["tips"] = [option(tip + 1)]));
    refused(await publish("country_rules", scope), "tips.0.amount: can be at most");
    expect(await live("country_rules", scope)).toEqual(before);
    await mustPublish("country_rules", scope, (document) => void (document["tips"] = [option(70)]));
    const { liveVersion } = await read("country_rules", scope);
    await store("config_history", "country_rules", scope, (document) => void (document["tips"] = [option(tip + 1)]), liveVersion - 1);
    refused(await owner.post("/admin/config/country_rules/restore", { zoneId, version: liveVersion - 1, expectedVersion: liveVersion }), "tips.0.amount: can be at most");
    expect((await read("country_rules", scope)).liveVersion).toBe(liveVersion);
  });

  it("what is live above the limits stays: the other settings are saved and published, in the rules and in the rider document; a change above is refused", async () => {
    const scope = { zoneId };
    // Too high, nine of them and two the same: everything the page would refuse, live from before.
    const old = [1, 1, 2, 3, 4, 5, 6, 7].map((n) => option(n * 10)).concat(option(tip + 500));
    for (const doc of ["country_rules", "rider_app_config"] as const) for (const table of ["config_live", "config_drafts"] as const) await store(table, doc, scope, (document) => void (document["tips"] = old));
    await mustPublish("country_rules", scope, (document) => void (document["raiseSteps"] = [option(90)]));
    expect((await live("country_rules", scope))["tips"]).toEqual(old);
    await mustPublish("rider_app_config", scope, () => undefined);
    expect((await live("rider_app_config", scope))["tips"]).toEqual(old);
    // The ride still uses it: the owner's live setting is not cut silently.
    expect(await tipAmountsFor(sim.db, zoneId, currency)).toContain(tip + 500);
    for (const amount of [tip + 501, tip + 499, tip + 1]) refused(await save("country_rules", scope, (document) => void (document["tips"] = [option(amount)])), "tips.0.amount: can be at most");
    refused(await save("country_rules", scope, (document) => void (document["tips"] = [...old, option(5)])), "tips: at most 8 amounts");
    // The old high amount may stay beside a lower list, and once it is gone it does not come back.
    await mustPublish("country_rules", scope, (document) => void (document["tips"] = [option(50), option(tip + 500)]));
    await mustPublish("country_rules", scope, (document) => void (document["tips"] = [option(50)]));
    refused(await save("country_rules", scope, (document) => void (document["tips"] = [option(tip + 500)])), "tips.0.amount: can be at most");
  });
});

describe("the rider document of a scope without country rules", () => {
  it("has the same limits: a listed tip is charged from it", async () => {
    await sql`DELETE FROM config_live WHERE doc = 'country_rules' AND zone_id = 'standard-SE'`.execute(sim.db);
    const scope = { country: "SE" };
    refused(await save("rider_app_config", scope, (document) => void (document["tips"] = [{ amount: { amountMinor: 100_001, currency: "SEK" }, enabled: true }])), "tips.0.amount: can be at most 1000 SEK");
    expect((await save("rider_app_config", scope, (document) => void (document["tips"] = [{ amount: { amountMinor: 100_000, currency: "SEK" }, enabled: true }]))).status).toBe(200);
  });
});

describe.each(ZONES)("the waiting rules in $currency", ({ zoneId, country, currency, unit }) => {
  const money = (whole: number) => ({ amountMinor: Math.round(whole * unit), currency });
  const RULES = ["farPickup", "rideTypes.scheduled", "rideTypes.airport", "rideTypes.event"] as const;
  const ruleOf = (document: Json, id: string): Json => id.split(".").reduce((at, key) => at[key] as Json, document["waiting"] as Json);
  const KEEP = { on: true, freeWaitMin: null, perMin: null, noShowAfterMin: null, noShowFee: null };
  const set = (id: string, values: Json) => (document: Json) => void Object.assign(ruleOf(document, id), KEEP, values);
  const scopes: Scope[] = [{ zoneId }, { country }];
  const limits: [field: string, low: unknown, high: unknown, below: unknown, above: unknown][] = [
    ["freeWaitMin", 0, 60, null, 61],
    ["perMin", money(0), money(1000), { amountMinor: -1, currency }, { amountMinor: 1000 * unit + 1, currency }],
    ["noShowAfterMin", 1, 60, 0, 61],
    ["noShowFee", money(0), money(1000), { amountMinor: -1, currency }, { amountMinor: 1000 * unit + 1, currency }],
  ];

  it("the lowest and the highest value of every rule is saved and published", async () => {
    for (const scope of scopes) {
      await mustPublish("driver_app_config", scope, (document) => RULES.forEach((id) => set(id, Object.fromEntries(limits.map(([field, low]) => [field, low])))(document)));
      await mustPublish("driver_app_config", scope, (document) => RULES.forEach((id) => set(id, Object.fromEntries(limits.map(([field, , high]) => [field, high])))(document)));
    }
  });

  it("outside them is refused for every rule, named by its field, and nothing is stored", async () => {
    for (const scope of scopes) {
      const before = await read("driver_app_config", scope);
      for (const id of RULES) for (const [field, , , below, above] of limits) for (const value of [below, above]) if (value !== null) refused(await save("driver_app_config", scope, set(id, { [field]: value })), `waiting.${id}.${field}: must be `);
      for (const id of RULES.filter((rule) => rule !== "rideTypes.scheduled")) refused(await save("driver_app_config", scope, set(id, { freeWaitMin: 10, noShowAfterMin: 9 })), `waiting.${id}.noShowAfterMin: must not be before the free wait ends`);
      expect(await read("driver_app_config", scope)).toEqual(before);
    }
  });

  it("a far pickup starts 0.5 to 50 km away while the rule is on; off is not checked; what is live stays", async () => {
    const km = (value: number, on = true) => set("farPickup", { km: value, on });
    for (const scope of scopes) {
      for (const value of [0.5, 50]) await mustPublish("driver_app_config", scope, km(value));
      for (const value of [0, 0.4, 50.1]) refused(await save("driver_app_config", scope, km(value)), "waiting.farPickup.km: must be 0.5 to 50 km");
    }
    const scope = { zoneId };
    expect((await save("driver_app_config", scope, km(80, false))).status).toBe(200);
    for (const table of ["config_live", "config_drafts"] as const) await store(table, "driver_app_config", scope, km(80));
    await mustPublish("driver_app_config", scope, set("rideTypes.event", { freeWaitMin: 4 }));
    refused(await save("driver_app_config", scope, km(81)), "waiting.farPickup.km: must be 0.5 to 50 km");
    await mustPublish("driver_app_config", scope, km(5));
  });

  it("a rule that is off is not checked, as on the page; turning it on checks it", async () => {
    const scope = { zoneId };
    await mustPublish("driver_app_config", scope, set("farPickup", { on: false, noShowFee: money(5000) }));
    refused(await save("driver_app_config", scope, set("farPickup", { noShowFee: money(5000) })), "waiting.farPickup.noShowFee: must be 0 to 1000");
    await mustPublish("driver_app_config", scope, set("farPickup", {}));
  });

  it("a booked ride's free wait is the reservation policy's: a no-show time before it is saved, as today", async () => {
    await mustPublish("driver_app_config", { zoneId }, set("rideTypes.scheduled", { freeWaitMin: 30, noShowAfterMin: 20 }));
  });

  it("a too high rule in an old draft is refused on publish, and in an old version on restore", async () => {
    const scope = { zoneId };
    expect((await save("driver_app_config", scope, set("farPickup", { freeWaitMin: 2 }))).status).toBe(200);
    await store("config_drafts", "driver_app_config", scope, set("farPickup", { perMin: money(1001) }));
    refused(await publish("driver_app_config", scope), "waiting.farPickup.perMin: must be 0 to 1000");
    await mustPublish("driver_app_config", scope, set("farPickup", { freeWaitMin: 3 }));
    const { liveVersion } = await read("driver_app_config", scope);
    await store("config_history", "driver_app_config", scope, set("farPickup", { perMin: money(1001) }), liveVersion - 1);
    refused(await owner.post("/admin/config/driver_app_config/restore", { zoneId, version: liveVersion - 1, expectedVersion: liveVersion }), "waiting.farPickup.perMin: must be 0 to 1000");
  });

  it("a price of a rule that is on is in the document's currency, else refused, also a code nobody knows; one that is live does not stop the other settings and can be repaired", async () => {
    const other = currency === "EUR" ? "SEK" : "EUR";
    for (const scope of scopes) {
      const original = await live("driver_app_config", scope);
      const before = await read("driver_app_config", scope);
      for (const id of RULES)
        for (const field of ["perMin", "noShowFee"])
          for (const code of [other, "XXX"]) refused(await save("driver_app_config", scope, set(id, { [field]: { ...money(1), currency: code } })), `waiting.${id}.${field}: must be in ${currency}`);
      expect(await read("driver_app_config", scope)).toEqual(before);
      for (const code of [other, "XXX"]) {
        // Live from before this check, above the limit too.
        const wrong = set("rideTypes.airport", { noShowFee: { ...money(2000), currency: code } });
        await store("config_live", "driver_app_config", scope, wrong);
        await store("config_drafts", "driver_app_config", scope, wrong);
        await mustPublish("driver_app_config", scope, set("farPickup", { freeWaitMin: 7 }));
        // The same number in yet another currency is a change.
        refused(await save("driver_app_config", scope, set("rideTypes.airport", { noShowFee: { ...money(2000), currency: code === "XXX" ? other : "XXX" } })), "waiting.rideTypes.airport.noShowFee: must be in");
        refused(await save("driver_app_config", scope, set("rideTypes.airport", { noShowFee: money(2000) })), "waiting.rideTypes.airport.noShowFee: must be 0 to 1000");
        await mustPublish("driver_app_config", scope, set("rideTypes.airport", { noShowFee: money(20) }));
      }
      await mustPublish("driver_app_config", scope, (document) => void (document["waiting"] = structuredClone(original["waiting"])));
    }
  });

  it("what is live above the limits stays and is still used; a change above is refused; the server's own rewrites pass", async () => {
    const scope = { zoneId };
    const high = set("farPickup", { freeWaitMin: 90, noShowAfterMin: 80, noShowFee: money(2000) });
    for (const table of ["config_live", "config_drafts"] as const) await store(table, "driver_app_config", scope, high);
    await mustPublish("driver_app_config", scope, set("rideTypes.airport", { freeWaitMin: 12 }));
    const waiting = (await live("driver_app_config", scope))["waiting"] as Json;
    const base = { freeWaitMin: 5, perMin: money(1), noShowAfterMin: 5, noShowFee: money(50) };
    expect(effectiveWaiting(base, waitingExtrasOf(waiting, currency), { kind: "live", pickupInAirportZone: false, inEvent: false, acceptPickupMeters: 99_000 })).toMatchObject({ freeWaitMin: 90, noShowFee: money(2000) });
    refused(await save("driver_app_config", scope, (document) => void (ruleOf(document, "farPickup")["noShowFee"] = money(2001))), "waiting.farPickup.noShowFee: must be 0 to 1000");
    refused(await save("driver_app_config", scope, (document) => void (ruleOf(document, "farPickup")["noShowAfterMin"] = 85)), "waiting.farPickup.noShowAfterMin: must be 1 to 60 minutes");
    // The country rules write the driver document again (driver bonus limits): never stopped.
    await mustPublish("country_rules", scope, (document) => void (document["driverBonus"] = { ...document["driverBonus"], defaultLimit: { ...document["driverBonus"]["defaultLimit"], amountMinor: document["driverBonus"]["defaultLimit"]["amountMinor"] - 10 } }));
    expect(((await live("driver_app_config", scope))["waiting"] as Json)["farPickup"]["noShowFee"]).toEqual(money(2000));
    await mustPublish("driver_app_config", scope, set("farPickup", {}));
    // Back to the country's standard has no amounts of its own to refuse.
    const back = await owner.post("/admin/config/driver_app_config/use-standard", { zoneId, expectedVersion: (await read("driver_app_config", scope)).version });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
  });
});
