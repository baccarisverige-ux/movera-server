import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleaningFeeProblem } from "../../src/config/pricingRules.js";
import { Sim, type Admin, type Json } from "./harness.js";

/**
 * Job 23: the highest cleaning or damage fee, 2,000 kr in Sweden (owner 2026-12-15) and 150 EUR in France (2026-12-16
 * Q12), on save, on publish and on restore. A higher fee that is already live is never changed by the server and never
 * blocks the zone's other prices; only a new or changed fee above the maximum is refused.
 */
let sim: Sim;
let owner: Admin;
const money = (amountMinor: number, currency: string) => ({ amountMinor, currency });

beforeAll(async () => {
  sim = await Sim.start();
  owner = await sim.owner();
}, 90_000);
afterAll(async () => {
  await sim.stop();
});

const read = async (zoneId: string): Promise<{ version: number; liveVersion: number; document: Json }> => {
  const res = await owner.get(`/admin/config/pricing?zoneId=${zoneId}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const { pickupLock: _served, ...document } = res.body["document"] as Json;
  void _served;
  return { version: res.body["version"] as number, liveVersion: res.body["liveVersion"] as number, document };
};
const save = async (zoneId: string, cleaningFee: Json) => {
  const { version, document } = await read(zoneId);
  return owner.put("/admin/config/pricing", { expectedVersion: version, zoneId, document: { ...document, fees: { ...document["fees"], cleaningFee } } });
};
const publish = async (zoneId: string) => owner.post("/admin/config/pricing/publish", { zoneId, expectedVersion: (await read(zoneId)).version });
/** A fee saved before the maximum existed: written straight into the stored documents. */
const store = async (table: "config_live" | "config_drafts" | "config_history", zoneId: string, amountMinor: number) => {
  await sql`UPDATE ${sql.table(table)} SET document = jsonb_set(document::jsonb, '{fees,cleaningFee,amountMinor}', ${String(amountMinor)}::jsonb) WHERE doc = 'pricing' AND zone_id = ${zoneId}`.execute(sim.db);
};
const liveFee = async (zoneId: string) => {
  const row = await sim.db.selectFrom("config_live").select("document").where("doc", "=", "pricing").where("zone_id", "=", zoneId).executeTakeFirstOrThrow();
  return (row.document as Json)["fees"].cleaningFee.amountMinor as number;
};

describe.each([
  { zoneId: "Z001", currency: "SEK", max: 200_000, text: "2000 SEK" },
  { zoneId: "FR-PC", currency: "EUR", max: 15_000, text: "150 EUR" },
])("job 23: the highest cleaning fee in $zoneId", ({ zoneId, currency, max, text }) => {
  it("the maximum itself is saved and published", async () => {
    expect((await save(zoneId, money(max, currency))).status).toBe(200);
    const done = await publish(zoneId);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(await liveFee(zoneId)).toBe(max);
  });

  it("one minor unit more is refused on save, with the maximum in words, and nothing is stored", async () => {
    const before = await read(zoneId);
    const res = await save(zoneId, money(max + 1, currency));
    expect(res.status).toBe(400);
    expect(res.body["reason"]).toBe("invalid_document");
    expect(res.body["message"]).toContain(`can be at most ${text}`);
    expect(await read(zoneId)).toEqual(before);
  });

  it("a higher fee already in the draft is refused on publish; the live fee stays", async () => {
    // Publish a change first, so the zone has its own draft.
    expect((await save(zoneId, money(max - 100, currency))).status).toBe(200);
    await store("config_drafts", zoneId, max + 100);
    const res = await publish(zoneId);
    expect(res.status).toBe(400);
    expect(res.body["message"]).toContain(`can be at most ${text}`);
    expect(await liveFee(zoneId)).toBe(max);
    expect((await read(zoneId)).document["fees"].cleaningFee.amountMinor).toBe(max + 100);
    // Lowering it is the way out.
    expect((await save(zoneId, money(max, currency))).status).toBe(200);
    expect((await publish(zoneId)).status).toBe(200);
  });

  it("restoring an old version with a higher fee is refused; the live document stays", async () => {
    const { liveVersion } = await read(zoneId);
    await store("config_history", zoneId, max + 100);
    const res = await owner.post("/admin/config/pricing/restore", { zoneId, version: liveVersion - 1, expectedVersion: liveVersion });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body["message"]).toContain(`can be at most ${text}`);
    expect((await read(zoneId)).liveVersion).toBe(liveVersion);
  });
});

describe("job 23: a higher fee that is already live", () => {
  /** Another change than the fee: a scheduled surge. The fee is sent back as it was read, like the admin does. */
  const surgeChange = async (zoneId: string, cleaningFee?: Json) => {
    const { version, document } = await read(zoneId);
    const surge = { ...document["surge"], scheduled: [{ id: "s-job23", name: "Fair", multiplier: 1.4, startsAt: "2027-01-10T10:00:00Z", endsAt: "2027-01-10T12:00:00Z" }] };
    return owner.put("/admin/config/pricing", { expectedVersion: version, zoneId, document: { ...document, surge, ...(cleaningFee ? { fees: { ...document["fees"], cleaningFee } } : {}) } });
  };

  it("live 190 EUR: a surge change is saved and published, the fee is still 190", async () => {
    await store("config_live", "FR-PC", 19_000);
    await store("config_drafts", "FR-PC", 19_000);
    const saved = await surgeChange("FR-PC");
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const done = await publish("FR-PC");
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(await liveFee("FR-PC")).toBe(19_000);
    expect((await read("FR-PC")).document["surge"].scheduled).toHaveLength(1);
  });

  it("live 190 EUR: another fee above 150 is refused, higher or lower; 150 is taken, and then 190 is refused again", async () => {
    for (const amount of [19_001, 18_999, 15_001]) expect((await save("FR-PC", money(amount, "EUR"))).status, String(amount)).toBe(400);
    expect((await save("FR-PC", money(15_000, "EUR"))).status).toBe(200);
    expect((await save("FR-PC", money(19_000, "EUR"))).status).toBe(200); // still the live fee: nothing was published
    expect((await save("FR-PC", money(15_000, "EUR"))).status).toBe(200);
    expect((await publish("FR-PC")).status).toBe(200);
    expect((await save("FR-PC", money(19_000, "EUR"))).status).toBe(400);
    // Restoring the version with 190 EUR is refused too.
    const { liveVersion } = await read("FR-PC");
    const back = await owner.post("/admin/config/pricing/restore", { zoneId: "FR-PC", version: liveVersion - 1, expectedVersion: liveVersion });
    expect(back.status, JSON.stringify(back.body)).toBe(400);
    expect(await liveFee("FR-PC")).toBe(15_000);
  });

  it("a zone on its country standard may keep the standard's higher fee when it gets its own prices", async () => {
    const zone = await sim.db.selectFrom("zones").select("zone_id").where("country", "=", "FR").where("zone_id", "not in", sim.db.selectFrom("config_live").select("zone_id").where("doc", "=", "pricing")).executeTakeFirst();
    const zoneId = zone!.zone_id;
    const standard = await sim.db.selectFrom("config_live").select("zone_id").where("doc", "=", "pricing").where("zone_id", "like", "%FR%").where("zone_id", "not like", "FR-%").executeTakeFirstOrThrow();
    await store("config_live", standard.zone_id, 19_000);
    expect((await read(zoneId)).document["fees"].cleaningFee.amountMinor).toBe(19_000);
    expect((await surgeChange(zoneId, money(19_100, "EUR"))).status).toBe(400);
    const saved = await surgeChange(zoneId);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((await publish(zoneId)).status).toBe(200);
    expect(await liveFee(zoneId)).toBe(19_000);
  });

  it("is shown as it is, and an unrelated server rewrite (archive a car type) still works and keeps it", async () => {
    await store("config_live", "Z001", 250_000);
    await store("config_drafts", "Z001", 250_000);
    expect((await read("Z001")).document["fees"].cleaningFee).toEqual(money(250_000, "SEK"));
    const archived = await owner.post("/admin/categories/pet/archive", { reason: "Not sold this winter" });
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    expect(await liveFee("Z001")).toBe(250_000);
  });

  it("Tunisia has no decided maximum; a document without the fee is fine", () => {
    expect(cleaningFeeProblem({ currency: "TND", fees: { cleaningFee: money(9_999_999, "TND") } })).toBeNull();
    expect(cleaningFeeProblem({ currency: "SEK", fees: {} })).toBeNull();
  });
});
