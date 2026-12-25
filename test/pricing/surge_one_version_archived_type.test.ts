import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";

let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let owner: Admin;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("an archived car type and Undo of a pricing publish", () => {
  it("does not quote the archived car type", async () => {
    const before = (await owner.get("/admin/config/pricing?zoneId=Z001")).body.document;
    expect(before.categories.pet.enabled, "pet must be on before").toBe(true);
    await sim.publish(owner, "pricing", "Z001", (doc) => ({ ...doc, categories: { ...doc["categories"], economy: { ...doc["categories"]["economy"], base: { amountMinor: 3100, currency: "SEK" } } } }));
    const archived = await owner.post("/admin/categories/pet/archive", { reason: "test" });
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    const history = (await owner.get("/admin/config/pricing/history?zoneId=Z001&limit=2")).body["items"] as Json[];
    const [latest, previous] = history;
    expect(previous!.document.categories.pet.enabled).toBe(true);
    const undone = await owner.post("/admin/config/pricing/restore", { zoneId: "Z001", version: previous!.version, expectedVersion: latest!.version });
    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    const quotes = await rider.quote({});
    expect(quotes.status).toBe(201);
    const ids = (quotes.body["quotes"] as Json[]).map((q) => q.categoryId);
    expect(ids, "archived car type is quoted").not.toContain("pet");
    expect(ids).toContain("economy");
    const asked = await rider.quote({ categoryIds: ["pet"] });
    expect([asked.status, asked.body["reason"]]).toEqual([400, "category_not_offered"]);
  });
  it("does not list the archived car type in the pickup times", async () => {
    const at = PLACES.nearSergels;
    const answer = await rider.get(`/rider/pickup-eta?lat=${at.lat}&lng=${at.lng}`);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const ids = (answer.body["categories"] as Json[]).map((c) => c.categoryId);
    expect(ids).toContain("economy");
    expect(ids, "archived car type has a pickup time").not.toContain("pet");
  });
  it("does not offer the archived car type as an upgrade", async () => {
    await sim.publish(owner, "dispatch", "Z001", (doc) => ({ ...doc, upgradeOffer: { on: true, validitySeconds: 30, ladder: { economy: "pet" } } }));
    const { tripId } = await rider.book({ categoryId: "economy" });
    const offered = await rider.post(`/trips/${tripId}/upgrade-quote`, { context: "cancel_sheet" });
    expect([offered.status, offered.body["reason"], offered.body["toCategoryId"]], "archived car type is offered as an upgrade").toEqual([409, "upgrade_not_offered", undefined]);
    // The next car type up skips it too: with every other dearer type off, there is nothing left to offer.
    await sim.publish(owner, "dispatch", "Z001", (doc) => ({ ...doc, upgradeOffer: { on: true, validitySeconds: 30, ladder: { economy: "next" } } }));
    await sim.db.updateTable("categories").set({ archived_at: sim.clock.now }).where("category_id", "<>", "economy").where("archived_at", "is", null).execute();
    const next = await rider.post(`/trips/${tripId}/upgrade-quote`, { context: "cancel_sheet" });
    await sim.db.updateTable("categories").set({ archived_at: null }).where("category_id", "not in", ["economy", "pet"]).execute();
    expect([next.status, next.body["reason"], next.body["toCategoryId"]], "the next car type up is an archived one").toEqual([409, "upgrade_not_offered", undefined]);
    expect((await rider.command(tripId, "cancel", { reasonCode: "plans_changed" })).status).toBe(200);
  });
});

describe("one surge change per zone at a time", () => {
  it("two Starts with the same expectedVersion: only one is saved", async () => {
    const start = sim.clock.now.toISOString();
    const end = new Date(sim.clock.now.getTime() + 60 * 60_000).toISOString();
    const flat = (m: number, v: number) => ({ expectedVersion: v, startAt: start, endAt: end, points: [{ atMin: 0, multiplier: m }, { atMin: 60, multiplier: m }] });
    const results = await Promise.all([owner.put("/admin/zones/Z001/surge", flat(2, 0)), owner.put("/admin/zones/Z001/surge", flat(3, 0)), owner.put("/admin/zones/Z001/surge", flat(4, 0)), owner.put("/admin/zones/Z001/surge", flat(5, 0))]);
    const statuses = results.map((r) => r.status);
    const rows = await sim.db.selectFrom("surge_schedules").select(["version", "cap"]).where("zone_id", "=", "Z001").execute();
    expect(statuses.filter((s) => s === 200).length, "more than one Start with the same expectedVersion was saved").toBe(1);
    expect(results.filter((r) => r.status !== 200).map((r) => [r.status, r.body.reason ?? r.body.code, r.body.projection?.version])).toEqual([1, 2, 3].map(() => [409, "version_mismatch", 1]));
    expect(rows.length).toBe(1);
  });
  it("Stop and Start at the same moment: not both 200", async () => {
    const cur = (await owner.get("/admin/zones/Z001/surge")).body;
    const v = cur.version as number;
    const start = sim.clock.now.toISOString();
    const end = new Date(sim.clock.now.getTime() + 60 * 60_000).toISOString();
    const [stopRes, startRes] = await Promise.all([owner.post("/admin/zones/Z001/surge/end", { expectedVersion: v }), owner.put("/admin/zones/Z001/surge", { expectedVersion: v, startAt: start, endAt: end, points: [{ atMin: 0, multiplier: 2.5 }, { atMin: 60, multiplier: 2.5 }] })]);
    expect([stopRes.status, startRes.status].filter((s) => s === 200).length, "Stop and Start both answered 200").toBe(1);
  });
  it("quotes do not wait for a surge change that is still running", async () => {
    await sim.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext('surge_schedule:Z001'))`.execute(trx);
      expect((await rider.quote({})).status).toBe(201);
    });
  });
});
