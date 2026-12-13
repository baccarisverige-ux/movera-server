import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Sim, type Admin, type Json } from "./harness.js";

/**
 * v0.18.222 (contract.json#pickupLock.setting; review 2026-12-13): GET /admin/config/pricing, draft and live, every
 * scope, always shows pickupLock, filled with { meters: 300 } when the stored document has none. Reading never writes;
 * a document saved without the key stays without it; history keeps the stored documents as they are.
 */
let sim: Sim;
let owner: Admin;

const stored = async (table: "config_live" | "config_drafts", zoneId: string) =>
  (await sim.db.selectFrom(table).select("document").where("doc", "=", "pricing").where("zone_id", "=", zoneId).executeTakeFirst())?.document as Json | undefined;

beforeAll(async () => {
  sim = await Sim.start();
  owner = await sim.owner();
}, 60_000);
afterAll(async () => {
  await sim.stop();
});

describe("GET /admin/config/pricing serves pickupLock", () => {
  it("every pricing scope that has a document shows pickupLock; the stored rows are not touched", async () => {
    const scopes = (await sim.db.selectFrom("config_live").select("zone_id").where("doc", "=", "pricing").execute()).map((r) => r.zone_id);
    expect(scopes.length).toBeGreaterThan(0);
    for (const zoneId of scopes) {
      const before = await stored("config_live", zoneId);
      const draftBefore = await stored("config_drafts", zoneId);
      expect(before).not.toHaveProperty("pickupLock");
      expect(draftBefore ?? {}).not.toHaveProperty("pickupLock");
      const query = zoneId.startsWith("standard-") ? `country=${zoneId.slice(9)}` : `zoneId=${zoneId}`;
      const got = await owner.get(`/admin/config/pricing?${query}`);
      expect(got.status, JSON.stringify(got.body)).toBe(200);
      expect(got.body["document"]["pickupLock"]).toEqual({ meters: 300, source: "default" });
      expect(await stored("config_live", zoneId)).toEqual(before);
      expect(await stored("config_drafts", zoneId)).toEqual(draftBefore);
    }
  });

  it("a draft saved without the key stays without it (and is still served 300); a set value is served as stored", async () => {
    const scope = (await sim.db.selectFrom("config_live").select("zone_id").where("doc", "=", "pricing").executeTakeFirstOrThrow()).zone_id;
    const query = scope.startsWith("standard-") ? `country=${scope.slice(9)}` : `zoneId=${scope}`;
    const at = scope.startsWith("standard-") ? { country: scope.slice(9) } : { zoneId: scope };
    const historyBefore = (await owner.get(`/admin/config/pricing/history?${query}`)).body;
    const got = (await owner.get(`/admin/config/pricing?${query}`)).body;
    const { pickupLock: _served, ...without } = got["document"] as Json;
    void _served;
    const put = await owner.put("/admin/config/pricing", { expectedVersion: got["version"], ...at, document: without });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(await stored("config_drafts", scope)).not.toHaveProperty("pickupLock");
    const again = (await owner.get(`/admin/config/pricing?${query}`)).body;
    expect(again["document"]["pickupLock"]).toEqual({ meters: 300, source: "default" });
    expect(await stored("config_drafts", scope)).not.toHaveProperty("pickupLock");
    // History is the stored documents, untouched by the served key.
    expect((await owner.get(`/admin/config/pricing/history?${query}`)).body).toEqual(historyBefore);
    // An admin's own value is stored and served as it is (0 = off).
    const set = await owner.put("/admin/config/pricing", { expectedVersion: again["version"], ...at, document: { ...without, pickupLock: { meters: 0 } } });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect((await stored("config_drafts", scope))!["pickupLock"]).toEqual({ meters: 0 });
    expect((await owner.get(`/admin/config/pricing?${query}`)).body["document"]["pickupLock"]).toEqual({ meters: 0, source: "own" });
    // A save that echoes the served source has it dropped (never refused, never stored).
    const echo = await owner.put("/admin/config/pricing", { expectedVersion: set.body["version"], ...at, document: { ...without, pickupLock: { meters: 0, source: "own" } } });
    expect(echo.status, JSON.stringify(echo.body)).toBe(200);
    expect((await stored("config_drafts", scope))!["pickupLock"]).toEqual({ meters: 0 });
    set.body["version"] = echo.body["version"];
    // Out of range is refused by the schema (0-1000).
    const bad = await owner.put("/admin/config/pricing", { expectedVersion: set.body["version"], ...at, document: { ...without, pickupLock: { meters: 1001 } } });
    expect(bad.status).toBe(400);
  });

  it("kept key: a save that leaves pickupLock out keeps the stored radius; removeKeys drops it; Restore brings an old version back as it was", async () => {
    const scope = (await sim.db.selectFrom("config_live").select("zone_id").where("doc", "=", "pricing").executeTakeFirstOrThrow()).zone_id;
    const query = scope.startsWith("standard-") ? `country=${scope.slice(9)}` : `zoneId=${scope}`;
    const at = scope.startsWith("standard-") ? { country: scope.slice(9) } : { zoneId: scope };
    const without = async () => {
      const got = (await owner.get(`/admin/config/pricing?${query}`)).body;
      const { pickupLock: _p, ...rest } = got["document"] as Json;
      void _p;
      return { version: got["version"] as number, rest };
    };
    // Live without the key (the starting point): published once with 120.
    let draft = await without();
    const set = await owner.put("/admin/config/pricing", { expectedVersion: draft.version, ...at, document: { ...draft.rest, pickupLock: { meters: 120 } } });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const before = (await owner.get(`/admin/config/pricing/history?${query}`)).body;
    const liveBefore = (before["items"] ?? before["versions"] ?? before["history"]) as Json[];
    const oldVersion = Math.max(...liveBefore.map((v) => v["version"] as number));
    const published = await owner.post("/admin/config/pricing/publish", { expectedVersion: set.body["version"], ...at });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect((await stored("config_live", scope))!["pickupLock"]).toEqual({ meters: 120 });
    // A save from another screen that leaves the key out keeps 120 (named in keptKeys of the answer).
    draft = await without();
    const other = await owner.put("/admin/config/pricing", { expectedVersion: draft.version, ...at, document: draft.rest });
    expect(other.status, JSON.stringify(other.body)).toBe(200);
    expect(other.body["keptKeys"]).toEqual(["pickupLock"]);
    expect((await stored("config_drafts", scope))!["pickupLock"]).toEqual({ meters: 120 });
    // removeKeys drops it: the stored draft has no key, the GET serves the default 300 again.
    const dropped = await owner.put("/admin/config/pricing", { expectedVersion: other.body["version"], ...at, document: draft.rest, removeKeys: ["pickupLock"] });
    expect(dropped.status, JSON.stringify(dropped.body)).toBe(200);
    expect(await stored("config_drafts", scope)).not.toHaveProperty("pickupLock");
    expect((await owner.get(`/admin/config/pricing?${query}`)).body["document"]["pickupLock"]).toEqual({ meters: 300, source: "default" });
    // Restore of the version before 120 (no key): live is "not set" again (not in restoreKeeps), served as 300.
    const liveVersion = (await sim.db.selectFrom("config_live").select("version").where("doc", "=", "pricing").where("zone_id", "=", scope).executeTakeFirstOrThrow()).version;
    const restored = await owner.post("/admin/config/pricing/restore", { ...at, version: oldVersion, expectedVersion: liveVersion });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(await stored("config_live", scope)).not.toHaveProperty("pickupLock");
    // And Restore of the 120 version brings 120 back.
    const live2 = (await sim.db.selectFrom("config_live").select("version").where("doc", "=", "pricing").where("zone_id", "=", scope).executeTakeFirstOrThrow()).version;
    const back = await owner.post("/admin/config/pricing/restore", { ...at, version: liveVersion, expectedVersion: live2 });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect((await stored("config_live", scope))!["pickupLock"]).toEqual({ meters: 120 });
  });

  it("another document is served as stored (no pickupLock added)", async () => {
    const scope = (await sim.db.selectFrom("config_live").select("zone_id").where("doc", "=", "dispatch").executeTakeFirstOrThrow()).zone_id;
    const query = scope.startsWith("standard-") ? `country=${scope.slice(9)}` : `zoneId=${scope}`;
    expect((await owner.get(`/admin/config/dispatch?${query}`)).body["document"]).not.toHaveProperty("pickupLock");
  });
});
