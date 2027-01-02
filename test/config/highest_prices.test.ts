import { readFileSync } from "node:fs";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sampleForZone } from "../../src/config/seedConfig.js";
import { Sim, type Admin, type Json } from "../e2e/harness.js";

/**
 * TEN OF TEN, point 5: the server refuses the same highest prices as the admin's Pricing page, on save, publish and
 * restore, per zone and for a country's standard. As with the cleaning fee (job 23), a higher price that is already live
 * may stay as it is, so the zone's other prices can still be changed.
 *
 * The numbers are written out here a second time, in minor units, as the page's own functions gave them (admin
 * webapp/src/pricing/zonePricing.ts priceMax, feeMax, routeMax).
 */
const CATEGORY: Record<string, [SEK: number, EUR: number, TND: number]> = {
  base: [100_000, 9_500, 300_000],
  perKm: [10_000, 950, 30_000],
  perMin: [5_000, 475, 15_000],
  "waiting.perMin": [5_000, 475, 15_000],
  stopWaitPerMin: [5_000, 475, 15_000],
  "waiting.noShowFee": [100_000, 9_500, 300_000],
  extraStopFee: [50_000, 4_750, 150_000],
  minimum: [200_000, 19_000, 600_000],
  maximum: [5_000_000, 475_000, 15_000_000],
};
const CHILD_SEAT_FEE = [50_000, 4_750, 150_000] as const;
const FEES: Record<string, [SEK: number, EUR: number, TND: number]> = {
  airportPickup: [100_000, 9_500, 300_000],
  airportDropoff: [100_000, 9_500, 300_000],
  reservationFee: [100_000, 9_500, 300_000],
};
const ROUTE = [2_000_000, 190_000, 6_000_000] as const;
const ZONES = [
  { zoneId: "Z001", country: "SE", currency: "SEK", at: 0, highBase: "1000 SEK" },
  { zoneId: "FR-PC", country: "FR", currency: "EUR", at: 1, highBase: "95 EUR" },
  { zoneId: "TN-TC", country: "TN", currency: "TND", at: 2, highBase: "300 TND" },
] as const;

type Scope = { zoneId: string } | { country: string };
let sim: Sim;
let owner: Admin;
beforeAll(async () => {
  sim = await Sim.start();
  owner = await sim.owner();
  // The test server has no Tunisian prices: the sample ones, for the country's standard and for the zone itself.
  const sample = JSON.parse(readFileSync(new URL("../../contracts/fixtures/config/pricing_document.json", import.meta.url), "utf8")) as Json;
  for (const [scope, zoneId] of [[{ country: "TN" }, "standard-TN"], [{ zoneId: "TN-TC" }, "TN-TC"]] as const) {
    const document = sampleForZone(sample, { zoneId, currency: "TND", country: "TN", timeZone: "Africa/Tunis" });
    const first = await owner.get(`/admin/config/pricing?${"zoneId" in scope ? `zoneId=${scope.zoneId}` : "country=TN"}`);
    const saved = await owner.put("/admin/config/pricing", { ...scope, expectedVersion: (first.body["version"] as number | undefined) ?? 1, document });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((await owner.post("/admin/config/pricing/publish", { ...scope, expectedVersion: saved.body["version"] })).status).toBe(200);
  }
}, 90_000);
afterAll(async () => {
  await sim?.stop();
});

/** Every limited value of a document in this currency: its path, its highest value, and how to set it. */
function fields(at: number, currency: string): { path: string; max: number; set: (document: Json, amountMinor: number) => void }[] {
  const money = (amountMinor: number) => ({ amountMinor, currency });
  const inCategory = (id: string, field: string, max: number) => ({
    path: `categories.${id}.${field}`,
    max,
    set: (document: Json, amountMinor: number) => {
      const category = document["categories"][id] as Json;
      // A minimum above the maximum is its own refusal: no maximum here, so only the limit can stop it.
      if (field === "minimum") category["maximum"] = null;
      const [key, inner] = field.split(".") as [string, string | undefined];
      if (inner === undefined) category[key] = money(amountMinor);
      else category[key] = { ...category[key], [inner]: money(amountMinor) };
    },
  });
  return [
    ...Object.entries(CATEGORY).map(([field, max]) => inCategory("economy", field, max[at]!)),
    inCategory("child_seat", "childSeatFee", CHILD_SEAT_FEE[at]!),
    ...Object.entries(FEES).map(([fee, max]) => ({ path: `fees.${fee}`, max: max[at]!, set: (document: Json, amountMinor: number) => void (document["fees"][fee] = money(amountMinor)) })),
    {
      path: "fixedRoutes.r-high",
      max: ROUTE[at]!,
      set: (document: Json, amountMinor: number) => void (document["fixedRoutes"] = [{ id: "r-high", from: "Airport", to: "City", categoryId: "economy", price: money(amountMinor) }]),
    },
  ];
}

const query = (scope: Scope) => ("zoneId" in scope ? `zoneId=${scope.zoneId}` : `country=${scope.country}`);
const keyOf = (scope: Scope) => ("zoneId" in scope ? scope.zoneId : `standard-${scope.country}`);
const read = async (scope: Scope): Promise<{ version: number; liveVersion: number; document: Json }> => {
  const res = await owner.get(`/admin/config/pricing?${query(scope)}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const { pickupLock: _served, ...document } = res.body["document"] as Json;
  void _served;
  return { version: res.body["version"] as number, liveVersion: res.body["liveVersion"] as number, document };
};
const save = async (scope: Scope, change: (document: Json) => void) => {
  const { version, document } = await read(scope);
  change(document);
  return owner.put("/admin/config/pricing", { expectedVersion: version, ...scope, document });
};
const publish = async (scope: Scope) => owner.post("/admin/config/pricing/publish", { ...scope, expectedVersion: (await read(scope)).version });
const live = async (scope: Scope): Promise<Json> => (await sim.db.selectFrom("config_live").select("document").where("doc", "=", "pricing").where("zone_id", "=", keyOf(scope)).executeTakeFirstOrThrow()).document as Json;
/** A document written straight into the store: a price saved before the limit existed. */
const store = async (table: "config_live" | "config_drafts" | "config_history", scope: Scope, change: (document: Json) => void) => {
  const row = await sql<{ document: Json; version: number }>`SELECT document, version FROM ${sql.table(table)} WHERE doc = 'pricing' AND zone_id = ${keyOf(scope)} ORDER BY version DESC LIMIT 1`.execute(sim.db);
  const document = structuredClone(row.rows[0]!.document);
  change(document);
  await sql`UPDATE ${sql.table(table)} SET document = ${JSON.stringify(document)}::jsonb WHERE doc = 'pricing' AND zone_id = ${keyOf(scope)} AND version = ${row.rows[0]!.version}`.execute(sim.db);
};
const surge = (name: string) => (document: Json) => {
  document["surge"] = { ...document["surge"], scheduled: [{ id: "s-high", name, multiplier: 1.4, startsAt: "2027-01-10T10:00:00Z", endsAt: "2027-01-10T12:00:00Z" }] };
};

describe.each(ZONES)("the highest prices in $currency ($zoneId)", ({ zoneId, currency, at, highBase }) => {
  const scope = { zoneId };

  it("P2: every price exactly at its highest value is saved and published", async () => {
    const res = await save(scope, (document) => {
      for (const field of fields(at, currency)) if (field.path !== "categories.economy.minimum") field.set(document, field.max);
      fields(at, currency).find((f) => f.path === "categories.economy.minimum")!.set(document, CATEGORY["minimum"]![at]!);
      document["categories"]["economy"]["maximum"] = { amountMinor: CATEGORY["maximum"]![at]!, currency };
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const done = await publish(scope);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect((await live(scope))["categories"]["economy"]["base"]["amountMinor"]).toBe(CATEGORY["base"]![at]);
  });

  it("P1: each price one minor unit above is refused on save, named by its field, and nothing is stored", async () => {
    const before = await read(scope);
    const notRefused: string[] = [];
    for (const field of fields(at, currency)) {
      const res = await save(scope, (document) => field.set(document, field.max + 1));
      const named = String(res.body["message"] ?? "").includes(`${field.path}: `) && String(res.body["message"]).includes("can be at most");
      if (res.status !== 400 || res.body["reason"] !== "invalid_document" || !named) notRefused.push(`${field.path} ${field.max + 1} → ${res.status}`);
      if (res.status === 200) expect((await save(scope, (document) => Object.assign(document, structuredClone(before.document)))).status).toBe(200);
    }
    expect(notRefused).toEqual([]);
    expect(await read(scope)).toEqual(before);
  });

  it("P1: the refusal says the highest price; all too high prices are named together", async () => {
    const res = await save(scope, (document) => {
      for (const field of fields(at, currency)) if (/\.base$|airportPickup$/.test(field.path)) field.set(document, field.max + 1);
    });
    expect(res.status).toBe(400);
    expect(res.body["message"]).toContain(`categories.economy.base: can be at most ${highBase}`);
    expect(res.body["message"]).toContain("fees.airportPickup: can be at most");
  });

  it("P1: a too high price that is already in the draft is refused on publish; the live prices stay", async () => {
    expect((await save(scope, surge("draft"))).status).toBe(200);
    const before = await live(scope);
    await store("config_drafts", scope, (document) => fields(at, currency)[0]!.set(document, CATEGORY["base"]![at]! + 1));
    const res = await publish(scope);
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body["reason"]).toBe("invalid_document");
    expect(await live(scope)).toEqual(before);
    // The way out: lower it.
    expect((await save(scope, (document) => fields(at, currency)[0]!.set(document, CATEGORY["base"]![at]!))).status).toBe(200);
    expect((await publish(scope)).status).toBe(200);
  });

  it("P5: restoring an old version with a too high price is refused, as for the cleaning fee", async () => {
    const { liveVersion } = await read(scope);
    await sql`UPDATE config_history SET document = jsonb_set(document::jsonb, '{fees,reservationFee,amountMinor}', ${String(FEES["reservationFee"]![at]! + 1)}::jsonb) WHERE doc = 'pricing' AND zone_id = ${zoneId} AND version = ${liveVersion - 1}`.execute(sim.db);
    const res = await owner.post("/admin/config/pricing/restore", { zoneId, version: liveVersion - 1, expectedVersion: liveVersion });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body["message"]).toContain("fees.reservationFee: can be at most");
    expect((await read(scope)).liveVersion).toBe(liveVersion);
  });

  it("P4: each price that is live above its limit stays, so the rest can be published; another too high value is refused, a lower one is saved", async () => {
    for (const field of fields(at, currency)) {
      const high = (document: Json) => field.set(document, field.max + 500);
      const original = await live(scope);
      await store("config_live", scope, high);
      await store("config_drafts", scope, high);
      const other = await save(scope, surge(field.path));
      expect(other.status, `${field.path} ${JSON.stringify(other.body)}`).toBe(200);
      const done = await publish(scope);
      expect(done.status, `${field.path} ${JSON.stringify(done.body)}`).toBe(200);
      expect((await live(scope))["surge"]["scheduled"][0]["name"]).toBe(field.path);
      for (const amount of [field.max + 501, field.max + 499, field.max + 1]) expect((await save(scope, (document) => field.set(document, amount))).status, `${field.path} ${amount}`).toBe(400);
      // Another price above its own limit is not let through by this one.
      const second = fields(at, currency).find((f) => f.path !== field.path && f.path.startsWith("fees."))!;
      expect((await save(scope, (document) => second.set(document, second.max + 1))).status, `${field.path} + ${second.path}`).toBe(400);
      const lowered = await save(scope, (document) => Object.assign(document, { ...structuredClone(original), surge: document["surge"] }));
      expect(lowered.status, `${field.path} ${JSON.stringify(lowered.body)}`).toBe(200);
      expect((await publish(scope)).status).toBe(200);
      expect((await save(scope, high)).status, `${field.path} again`).toBe(400);
    }
  }, 60_000);

  it("P4: a fixed route that is live above its limit stays only as the same route, and only as often as it is live", async () => {
    const original = await live(scope);
    const price = { amountMinor: ROUTE[at] + 500, currency };
    const place = (lat: number) => ({ lat, lng: 18, radiusMeters: 500 });
    const route: Json = { id: "r-high", from: "Airport", to: "City", categoryId: "economy", price, fromPlace: place(59), toPlace: place(60) };
    const high = (...routes: Json[]) => (document: Json) => void (document["fixedRoutes"] = routes);
    await store("config_live", scope, high(route));
    await store("config_drafts", scope, high(route));
    const other = { ...route, id: "r-low", price: { amountMinor: ROUTE[at], currency } };
    expect((await save(scope, high(other, route))).status).toBe(200);
    const notRefused: string[] = [];
    for (const [what, routes] of Object.entries({
      "another from": [{ ...route, from: "Harbour" }],
      "another to": [{ ...route, to: "Harbour" }],
      "another place to start": [{ ...route, fromPlace: place(58) }],
      "another place to end": [{ ...route, toPlace: place(58) }],
      "a wider place": [{ ...route, toPlace: { ...place(60), radiusMeters: 5000 } }],
      "no places": [{ id: route["id"], from: route["from"], to: route["to"], categoryId: route["categoryId"], price }],
      "another car type": [{ ...route, categoryId: "premium" }],
      "another id": [{ ...route, id: "r-new" }],
      "three times": [route, route, route],
      "twice, the second to another place": [route, { ...route, to: "Harbour" }],
    })) {
      const res = await save(scope, high(...routes));
      if (res.status !== 400 || res.body["reason"] !== "invalid_document" || !String(res.body["message"]).includes("fixedRoutes.r-")) notRefused.push(`${what} → ${res.status}`);
    }
    expect(notRefused).toEqual([]);
    // Live twice: may stay twice, not three times.
    await store("config_live", scope, high(route, route));
    expect((await save(scope, high(route, route))).status).toBe(200);
    expect((await save(scope, high(route, route, route))).status).toBe(400);
    const back = (document: Json) => void Object.assign(document, structuredClone(original));
    await store("config_live", scope, back);
    await store("config_drafts", scope, back);
  });

  it("P4: a live document in another currency never excuses a price", async () => {
    const original = await live(scope);
    const [base] = fields(at, currency);
    const other = currency === "TND" ? "SEK" : "TND";
    const high = (document: Json) => base!.set(document, base!.max + 500);
    await store("config_live", scope, (document) => {
      high(document);
      document["currency"] = other;
      document["categories"]["economy"]["base"]["currency"] = other;
    });
    expect((await save(scope, high)).status).toBe(400);
    // The document's currency is right, only this price is in the other one: no excuse either.
    await store("config_live", scope, (document) => {
      document["currency"] = currency;
      document["categories"]["economy"]["base"]["currency"] = other;
    });
    expect((await save(scope, high)).status).toBe(400);
    await store("config_live", scope, (document) => void Object.assign(document, structuredClone(original)));
  });

  it("P8: a car type that is off has the same limits", async () => {
    const res = await save(scope, (document) => void (document["categories"]["pet"] = { ...document["categories"]["pet"], enabled: false, perKm: { amountMinor: CATEGORY["perKm"]![at]! + 1, currency } }));
    expect(res.status).toBe(400);
    expect(res.body["message"]).toContain("categories.pet.perKm: can be at most");
  });
});

describe("the country's standard, and the server's own changes", () => {
  it("P8: the standard has the same limits on its own road", async () => {
    for (const { country, currency, at } of ZONES) {
      const scope = { country };
      const res = await save(scope, (document) => fields(at, currency)[0]!.set(document, CATEGORY["base"]![at]! + 1));
      expect(res.status, country).toBe(400);
      const atLimit = await save(scope, (document) => fields(at, currency)[0]!.set(document, CATEGORY["base"]![at]!));
      expect(atLimit.status, `${country} ${JSON.stringify(atLimit.body)}`).toBe(200);
    }
  });

  it("P8: a zone without own prices keeps the standard's higher price when it gets its own, and can go back to the standard", async () => {
    const own = sim.db.selectFrom("config_live").select("zone_id").where("doc", "=", "pricing");
    const { zone_id: zoneId } = await sim.db.selectFrom("zones").select("zone_id").where("country", "=", "FR").where("zone_id", "not in", own).executeTakeFirstOrThrow();
    const scope = { zoneId };
    await store("config_live", { country: "FR" }, (document) => fields(1, "EUR")[0]!.set(document, 9_900));
    expect((await save(scope, (document) => fields(1, "EUR")[0]!.set(document, 9_901))).status).toBe(400);
    const saved = await save(scope, surge("own"));
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((await publish(scope)).status).toBe(200);
    expect((await live(scope))["categories"]["economy"]["base"]["amountMinor"]).toBe(9_900);
    const back = await owner.post("/admin/config/pricing/use-standard", { zoneId, expectedVersion: (await read(scope)).version });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
  });

  it("P6: the server's own rewrite (a car type archived in every zone) is never stopped by a higher live price", async () => {
    const scope = { zoneId: "Z001" };
    const high = (document: Json) => fields(0, "SEK")[0]!.set(document, 123_400);
    await store("config_live", scope, high);
    await store("config_drafts", scope, high);
    const archived = await owner.post("/admin/categories/pet/archive", { reason: "Not sold this winter" });
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    expect((await live(scope))["categories"]["economy"]["base"]["amountMinor"]).toBe(123_400);
    expect((await live(scope))["categories"]["pet"]["enabled"]).toBe(false);
  });
});
