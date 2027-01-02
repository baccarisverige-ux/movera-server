import { readFileSync } from "node:fs";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { Sim, type Admin, type Json } from "../e2e/harness.js";

/**
 * TEN OF TEN, point 5 (J-2c): every amount of the country rules and of the two app documents is in the document's own
 * currency, as every price of a pricing document is (J-2b, the same rule), on save, publish and restore, for a zone and
 * for a country's standard. What a ride does with the settings: settings_currency_rides.test.ts.
 */
type Doc = "country_rules" | "rider_app_config" | "driver_app_config";
type Scope = { zoneId: string } | { country: string };
const ZONE = { zoneId: "Z001" };
const SCOPES: Scope[] = [ZONE, { country: "SE" }];

/** Every place where money stands in the contract's schemas; `*` = a car type or ride type, a number = an entry of a list. */
const WAITING = ["perMin", "noShowFee", "perMinShown", "byCategory.*.perMin", "byCategory.*.noShowFee", "byCategory.*.perMinShown"].map((field) => `waiting.${field}`);
const CANCEL = ["live.*.min", "live.*.max", "reservation.*.min", "reservation.*.max"].map((field) => `cancelFees.${field}`);
const RANGE = ["ranges.0.perKm", "ranges.0.perMin"];
const PLACES: Record<Doc, string[]> = {
  country_rules: [
    "tips.0.amount", "raiseSteps.0.amount", "driverBonus.defaultLimit", "driverBonus.hardMax", "driverPayChangeMax", "walletCreditMax", "maxRiderDebt", "bonusCampaignMax",
    "driverOwesLimit.max", "driverPayRequest.minAmount", "moveraCredit.weeklyCapPerDriver",
  ],
  rider_app_config: ["tips.0.amount", "raiseSteps.0.amount", "promoCap", "pickupFee.byCategory.*.live", "pickupFee.byCategory.*.reservation", ...CANCEL, ...WAITING, "tipRules.customMax"],
  driver_app_config: [
    ...["perKm", "perMin", "maxPerRide", ...RANGE, ...[...RANGE, "maxPerRide", "riderFee.live", "riderFee.reservation"].map((field) => `byCategory.*.${field}`)].map((field) => `pickupPay.${field}`),
    "driverBonus.defaultLimit", "driverBonus.hardMax", ...CANCEL, ...WAITING,
    ...["farPickup", "rideTypes.scheduled", "rideTypes.airport", "rideTypes.event"].flatMap((rule) => [`waiting.${rule}.perMin`, `waiting.${rule}.noShowFee`]),
  ],
};
/** Two amounts that the server already refused by their own rule and reason. */
const OWN_REASON: Record<string, string> = { "moveraCredit.weeklyCapPerDriver": "invalid_credit_cap", "driverPayRequest.minAmount": "pay_request_invalid" };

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
/** Written straight into the store: a document from before this check. */
const store = async (table: "config_live" | "config_drafts" | "config_history", doc: Doc, scope: Scope, change: (document: Json) => void, version?: number) => {
  const rows = (await sql<{ document: Json; version: number }>`SELECT document, version FROM ${sql.table(table)} WHERE doc = ${doc} AND zone_id = ${keyOf(scope)} ORDER BY version DESC`.execute(sim.db)).rows;
  const row = version === undefined ? rows[0]! : rows.find((r) => r.version === version)!;
  const document = structuredClone(row.document);
  change(document);
  await sql`UPDATE ${sql.table(table)} SET document = ${JSON.stringify(document)}::jsonb WHERE doc = ${doc} AND zone_id = ${keyOf(scope)} AND version = ${row.version}`.execute(sim.db);
};
/** Puts an amount at a place, with what the schema needs around it. */
const AROUND: Record<string, Json> = {
  "cancelFees.live.*": { freeMin: 2, type: "fixed", value: 3500, min: null, max: null },
  "cancelFees.reservation.*": { freeMin: 60, type: "fixed", value: 3500, min: null, max: null },
  "pickupFee.byCategory.*": { live: null, reservation: null },
  "pickupPay.byCategory.*.riderFee": { live: null, reservation: null },
  driverOwesLimit: { enabled: false, max: null },
  driverPayRequest: { enabled: false },
};
const put = (place: string, currency: string, amountMinor = 1_000) => (document: Json) => {
  const keys = place.split(".");
  let at = document;
  keys.slice(0, -1).forEach((key, index) => {
    const name = key === "*" ? "economy" : key;
    at[name] ??= structuredClone(AROUND[keys.slice(0, index + 1).join(".")] ?? {});
    at = at[name] as Json;
  });
  at[keys.at(-1)!] = { amountMinor, currency };
};
const pathOf = (place: string) => place.replaceAll("*", "economy");
/** The app documents take these from the country rules on every save: one sent with an app document is never stored. */
const FROM_RULES = /^(tips|raiseSteps|driverBonus)\./;
/** A restore keeps today's value of these (KEPT_ON_RESTORE), so an old one never comes back. */
const KEPT = new Set(["maxRiderDebt", "driverOwesLimit.max", "driverPayRequest.minAmount"]);
const taken = (doc: Doc, place: string) => doc !== "country_rules" && FROM_RULES.test(place);
const refused = (res: { status: number; body: Json }, place: string): string[] => {
  const reason = OWN_REASON[place] ?? "invalid_document";
  const named = place in OWN_REASON || String(res.body["message"]).includes(`${pathOf(place)}: must be in SEK`);
  return res.status === 400 && res.body["reason"] === reason && named ? [] : [`${place} → ${res.status} ${String(res.body["reason"] ?? "")} ${String(res.body["message"] ?? "").slice(0, 160)}`];
};

beforeAll(async () => {
  sim = await Sim.start();
  owner = await sim.owner();
  // The zone and the standard get documents of their own, so there is a live one and a draft of each.
  // Twice: an older version to restore.
  for (const scope of SCOPES) for (const doc of Object.keys(PLACES) as Doc[]) for (const _time of [1, 2]) await mustPublish(doc, scope, () => void _time);
}, 90_000);
afterAll(async () => {
  await sim?.stop();
});

describe("every amount is in the document's currency", () => {
  it("the places tested here are all the places the contract's schemas have", () => {
    const schemas = (parse(readFileSync(new URL("../../contracts/openapi.yaml", import.meta.url), "utf8")) as Json)["components"]["schemas"] as Json;
    const placesOf = (name: string): string[] => {
      const found = new Set<string>();
      const walk = (schema: Json, path: string): void => {
        const ref = schema["$ref"] as string | undefined;
        if (ref?.endsWith("/Money")) return void found.add(path);
        if (ref) return walk(schemas[ref.split("/").pop()!] as Json, path);
        for (const [key, value] of Object.entries((schema["properties"] ?? {}) as Json)) walk(value as Json, path === "" ? key : `${path}.${key}`);
        for (const list of ["oneOf", "anyOf", "allOf"]) for (const part of (schema[list] ?? []) as Json[]) walk(part, path);
        if (schema["items"]) walk(schema["items"] as Json, `${path}.0`);
        if (typeof schema["additionalProperties"] === "object") walk(schema["additionalProperties"] as Json, `${path}.*`);
      };
      walk(schemas[name] as Json, "");
      return [...found].sort();
    };
    expect({ country_rules: placesOf("CountryRules"), rider_app_config: placesOf("RiderAppConfig"), driver_app_config: placesOf("DriverAppConfig") }).toEqual(
      Object.fromEntries(Object.entries(PLACES).map(([doc, places]) => [doc, [...places].sort()])),
    );
  });

  it.each(Object.keys(PLACES) as Doc[])("%s: each amount in another currency, or in one nobody knows, is refused on save, publish and restore, and named; nothing is stored", async (doc) => {
    const wrong: string[] = [];
    for (const scope of SCOPES) {
      const before = await read(doc, scope);
      const liveBefore = await live(doc, scope);
      const whole = (from: Json) => (document: Json) => {
        for (const key of Object.keys(document)) delete document[key];
        Object.assign(document, structuredClone(from));
      };
      for (const place of PLACES[doc]) {
        for (const currency of ["EUR", "XXX"]) {
          const res = await save(doc, scope, put(place, currency));
          if (taken(doc, place)) expect(JSON.stringify(res.body["document"]), place).not.toContain(`"${currency}"`);
          else wrong.push(...refused(res, place).map((what) => `save ${what}`));
          if (res.status === 200) expect((await save(doc, scope, whole(before.document))).status).toBe(200);
        }
        // In the draft, and in an older version, from before this check.
        await store("config_drafts", doc, scope, put(place, "EUR"));
        wrong.push(...refused(await publish(doc, scope), place).map((what) => `publish ${what}`));
        await store("config_drafts", doc, scope, whole(before.document));
        await store("config_live", doc, scope, whole(liveBefore));
        const { liveVersion } = await read(doc, scope);
        await store("config_history", doc, scope, whole(liveBefore), liveVersion - 1);
        await store("config_history", doc, scope, put(place, "EUR"), liveVersion - 1);
        const restored = await owner.post(`/admin/config/${doc}/restore`, { ...scope, version: liveVersion - 1, expectedVersion: liveVersion });
        if (taken(doc, place) || KEPT.has(place)) expect([restored.status, JSON.stringify(await live(doc, scope)).includes('"EUR"')], `${place} ${JSON.stringify(restored.body)}`).toEqual([200, false]);
        else wrong.push(...refused(restored, place).map((what) => `restore ${what}`));
        if ((await read(doc, scope)).liveVersion !== liveVersion) for (const table of ["config_live", "config_drafts"] as const) await store(table, doc, scope, whole(liveBefore));
      }
      // The same places in the right currency are taken.
      for (const place of PLACES[doc]) if (!/perMinShown|weeklyCap/.test(place)) {
        const res = await save(doc, scope, put(place, "SEK"));
        if (res.status !== 200) wrong.push(`SEK ${place} → ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
      }
      await store("config_drafts", doc, scope, whole(liveBefore));
      if (wrong.length === 0) expect(await live(doc, scope)).toEqual(liveBefore);
    }
    expect(wrong).toEqual([]);
  }, 120_000);

  it("already live: where the amount is used, another change beside it is refused and names it; the corrected document is saved and published", async () => {
    const cases: [Doc, string][] = [
      ["rider_app_config", "cancelFees.live.*.min"], ["rider_app_config", "cancelFees.reservation.*.max"], ["rider_app_config", "promoCap"], ["rider_app_config", "tipRules.customMax"],
      ["driver_app_config", "pickupPay.byCategory.*.ranges.0.perKm"], ["driver_app_config", "pickupPay.byCategory.*.maxPerRide"], ["driver_app_config", "pickupPay.byCategory.*.riderFee.live"],
      ["country_rules", "driverBonus.hardMax"], ["country_rules", "driverPayChangeMax"],
    ];
    for (const [doc, place] of cases) {
      const good = await live(doc, ZONE);
      for (const table of ["config_live", "config_drafts"] as const) await store(table, doc, ZONE, put(place, "EUR"));
      expect(refused(await save(doc, ZONE, (document) => void (document["tips"] = [{ amount: { amountMinor: 700, currency: "SEK" }, enabled: true }])), place)).toEqual([]);
      await mustPublish(doc, ZONE, (document) => {
        for (const key of Object.keys(document)) delete document[key];
        Object.assign(document, structuredClone(good));
      });
    }
  });

  it("already live: what a ride ignores (tips, raise steps, waiting) does not stop another change, but a second one is refused", async () => {
    const cases: [Doc, string][] = [["country_rules", "tips.0.amount"], ["country_rules", "raiseSteps.0.amount"], ["rider_app_config", "waiting.byCategory.*.perMinShown"], ["driver_app_config", "waiting.farPickup.noShowFee"]];
    for (const [doc, place] of cases) {
      const good = await live(doc, ZONE);
      for (const table of ["config_live", "config_drafts"] as const) await store(table, doc, ZONE, put(place, "EUR"));
      const other = doc === "driver_app_config" ? "pickupPay.byCategory.*.maxPerRide" : doc === "rider_app_config" ? "tipRules.customMax" : "walletCreditMax";
      await mustPublish(doc, ZONE, put(other, "SEK"));
      expect(refused(await save(doc, ZONE, put(place, "EUR", 1_001)), place)).toEqual([]);
      expect(refused(await save(doc, ZONE, put(place, "XXX")), place)).toEqual([]);
      await mustPublish(doc, ZONE, (document) => {
        for (const key of Object.keys(document)) delete document[key];
        Object.assign(document, structuredClone(good));
      });
    }
  });

  it("the server's own rewrites (publishing prices, back to the standard) are not stopped by one", async () => {
    const wrong = put("cancelFees.live.*.min", "EUR");
    for (const table of ["config_live", "config_drafts"] as const) await store(table, "rider_app_config", ZONE, wrong);
    const { body } = await owner.get("/admin/config/pricing?zoneId=Z001");
    const { pickupLock: _served, ...document } = body["document"] as Json;
    void _served;
    const before = (await read("rider_app_config", ZONE)).liveVersion;
    document["categories"]["economy"]["waiting"]["noShowFee"] = { amountMinor: 7_700, currency: "SEK" };
    const saved = await owner.put("/admin/config/pricing", { ...ZONE, expectedVersion: body["version"], document });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const done = await owner.post("/admin/config/pricing/publish", { ...ZONE, expectedVersion: saved.body["version"] });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const now = await read("rider_app_config", ZONE);
    expect(now.liveVersion).toBeGreaterThan(before);
    expect((await live("rider_app_config", ZONE))["waiting"]["byCategory"]["economy"]["noShowFee"]).toEqual({ amountMinor: 7_700, currency: "SEK" });
    const back = await owner.post("/admin/config/rider_app_config/use-standard", { ...ZONE, expectedVersion: now.version });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
  });
});
