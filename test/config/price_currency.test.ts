import { readFileSync } from "node:fs";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { Sim, type Admin, type Json } from "../e2e/harness.js";

/**
 * TEN OF TEN, point 5 (J-2b): every price of a pricing document is in the document's own currency, on save, publish and
 * restore, for a zone and for a country's standard. The server's own rewrites never stop on it.
 */
const money = (currency: string, amountMinor = 1_000) => ({ amountMinor, currency });
const inCategory = (id: string, field: string) => ({
  path: `categories.${id}.${field}`,
  set: (document: Json, currency: string) => {
    const category = document["categories"][id] as Json;
    const [key, inner] = field.split(".") as [string, string | undefined];
    // A maximum below the minimum is its own refusal.
    if (inner === undefined) category[key] = money(currency, field === "maximum" ? 500_000 : 1_000);
    else category[key] = { ...(key === "riderPickupFee" ? { live: null, reservation: null } : {}), ...category[key], [inner]: money(currency) };
  },
});
/** Every place where a price stands in the contract's PricingDocument (the test below compares this with the schema). */
const PLACES_OF_MONEY: { path: string; set: (document: Json, currency: string) => void }[] = [
  ...["base", "perKm", "perMin", "minimum", "maximum", "extraStopFee", "stopWaitPerMin", "waiting.perMin", "waiting.noShowFee", "riderPickupFee.live", "riderPickupFee.reservation"].map((field) => inCategory("economy", field)),
  inCategory("child_seat", "childSeatFee"),
  ...["airportPickup", "airportDropoff", "reservationFee", "cleaningFee"].map((fee) => ({ path: `fees.${fee}`, set: (document: Json, currency: string) => void (document["fees"][fee] = money(currency)) })),
  { path: "priceStep", set: (document, currency) => void (document["priceStep"] = money(currency)) },
  { path: "fixedRoutes.r-1", set: (document, currency) => void (document["fixedRoutes"] = [{ id: "r-1", from: "Airport", to: "City", categoryId: "economy", price: money(currency) }]) },
];

type Scope = { zoneId: string } | { country: string };
const ZONE = { zoneId: "Z001" };
const STANDARD = { country: "SE" };
let sim: Sim;
let owner: Admin;
beforeAll(async () => {
  sim = await Sim.start();
  owner = await sim.owner();
  // The zone gets its own prices (it used the country's standard).
  expect((await save(ZONE, surge("own"))).status).toBe(200);
  expect((await publish(ZONE)).status).toBe(200);
}, 90_000);
afterAll(async () => {
  await sim?.stop();
});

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
/** Written straight into the store: a document from before this check. */
const store = async (table: "config_live" | "config_drafts" | "config_history", scope: Scope, change: (document: Json) => void, version?: number) => {
  const row = await sql<{ document: Json; version: number }>`SELECT document, version FROM ${sql.table(table)} WHERE doc = 'pricing' AND zone_id = ${keyOf(scope)} AND (${version ?? null}::int IS NULL OR version = ${version ?? null}::int) ORDER BY version DESC LIMIT 1`.execute(sim.db);
  const document = structuredClone(row.rows[0]!.document);
  change(document);
  await sql`UPDATE ${sql.table(table)} SET document = ${JSON.stringify(document)}::jsonb WHERE doc = 'pricing' AND zone_id = ${keyOf(scope)} AND version = ${row.rows[0]!.version}`.execute(sim.db);
};
const surge = (name: string) => (document: Json) => {
  document["surge"] = { ...document["surge"], scheduled: [{ id: "s-cur", name, multiplier: 1.4, startsAt: "2027-01-10T10:00:00Z", endsAt: "2027-01-10T12:00:00Z" }] };
};
const expectRefused = (res: { status: number; body: Json }, path: string) => {
  expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(400);
  expect(res.body["reason"], path).toBe("invalid_document");
  expect(res.body["message"]).toContain(path);
  expect(res.body["message"]).toContain("must be in SEK");
};
const quoteWorks = async () => {
  const res = await (await sim.rider(0)).quote({ categoryIds: ["economy"] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
};

describe("every price is in the document's currency", () => {
  it("the places tested here are all the places the contract's schema has", () => {
    const schemas = (parse(readFileSync(new URL("../../contracts/openapi.yaml", import.meta.url), "utf8")) as Json)["components"]["schemas"] as Json;
    const found = new Set<string>();
    const walk = (schema: Json, path: string): void => {
      const ref = schema["$ref"] as string | undefined;
      if (ref?.endsWith("/Money")) return void found.add(path);
      if (ref) return walk(schemas[ref.split("/").pop()!] as Json, path);
      for (const [key, value] of Object.entries((schema["properties"] ?? {}) as Json)) walk(value as Json, `${path}.${key}`);
      for (const list of ["oneOf", "anyOf", "allOf"]) for (const part of (schema[list] ?? []) as Json[]) walk(part, path);
      if (schema["items"]) walk(schema["items"] as Json, `${path}.*`);
      if (typeof schema["additionalProperties"] === "object") walk(schema["additionalProperties"] as Json, `${path}.*`);
    };
    walk(schemas["PricingDocument"] as Json, "");
    const tested = PLACES_OF_MONEY.map(({ path }) => `.${path.replace(/^categories\.[^.]+/, "categories.*").replace(/^fixedRoutes\..*/, "fixedRoutes.*.price")}`);
    expect([...found].sort()).toEqual(tested.sort());
  });

  it.each([
    ["a zone", ZONE],
    ["a country's standard", STANDARD],
  ] as [string, Scope][])("%s: each price in another currency is refused on save and on publish, named; nothing is stored; the right one is taken", async (_name, scope) => {
    const wrong: string[] = [];
    for (const { path, set } of PLACES_OF_MONEY) {
      const before = await read(scope);
      const liveBefore = await live(scope);
      const res = await save(scope, (document) => set(document, "TND"));
      if (res.status !== 400) {
        wrong.push(`save ${path} → ${res.status}`);
        await save(scope, (document) => Object.assign(document, structuredClone(before.document)));
        continue;
      }
      expectRefused(res, path);
      expect(await read(scope)).toEqual(before);
      // The draft has it from before this check.
      await store("config_drafts", scope, (document) => set(document, "TND"));
      expectRefused(await publish(scope), path);
      expect(await live(scope)).toEqual(liveBefore);
      const repaired = await save(scope, (document) => set(document, "SEK"));
      expect(repaired.status, `${path} ${JSON.stringify(repaired.body)}`).toBe(200);
      expect((await save(scope, (document) => Object.assign(document, structuredClone(before.document)))).status).toBe(200);
    }
    expect(wrong).toEqual([]);
    await quoteWorks();
  }, 60_000);

  it("all wrong prices are named together", async () => {
    const res = await save(ZONE, (document) => {
      document["categories"]["economy"]["perKm"] = money("EUR");
      document["fees"]["airportPickup"] = money("TND");
    });
    expectRefused(res, "categories.economy.perKm");
    expect(res.body["message"]).toContain("fees.airportPickup");
  });

  it("restoring an old version with such a price is refused; the live prices stay and a quote works", async () => {
    for (const name of ["one", "two"]) {
      expect((await save(ZONE, surge(name))).status).toBe(200);
      expect((await publish(ZONE)).status).toBe(200);
    }
    const { liveVersion } = await read(ZONE);
    await store("config_history", ZONE, (document) => void (document["categories"]["economy"]["base"] = money("TND")), liveVersion - 1);
    expectRefused(await owner.post("/admin/config/pricing/restore", { ...ZONE, version: liveVersion - 1, expectedVersion: liveVersion }), "categories.economy.base");
    expect((await read(ZONE)).liveVersion).toBe(liveVersion);
    await quoteWorks();
  });

  it("a live document that already has one: another edit beside it is refused and says what to repair; the corrected document is saved, published and quotes work", async () => {
    const good = (await live(ZONE))["categories"]["economy"]["base"] as Json;
    const wrong = (document: Json) => void (document["categories"]["economy"]["base"] = { ...good, currency: "TND" });
    await store("config_live", ZONE, wrong);
    await store("config_drafts", ZONE, wrong);
    expectRefused(await save(ZONE, surge("beside")), "categories.economy.base");
    const repaired = await save(ZONE, (document) => void (document["categories"]["economy"]["base"] = good));
    expect(repaired.status, JSON.stringify(repaired.body)).toBe(200);
    const done = await publish(ZONE);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    await quoteWorks();
  });

  it("the server's own rewrite (a car type archived in every zone) is not stopped by one", async () => {
    const wrong = (document: Json) => void (document["fees"]["cleaningFee"] = money("TND"));
    await store("config_live", ZONE, wrong);
    await store("config_drafts", ZONE, wrong);
    const archived = await owner.post("/admin/categories/pet/archive", { reason: "Not sold this winter" });
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    expect((await live(ZONE))["categories"]["pet"]["enabled"]).toBe(false);
  });
});
