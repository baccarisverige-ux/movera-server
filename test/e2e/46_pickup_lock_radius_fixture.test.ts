import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import type { LatLng, Router } from "../../src/maps/routing.js";
import { Sim, type Admin, type Json, type Rider } from "./harness.js";

/**
 * v0.18.222 (contract.json#pickupLock.radius and .adminRead): the fixture's radius and adminRead cases
 * (fixtures/pickup_lock.json) replayed through the admin API (PUT + publish of the Stockholm zone document Z001 and the
 * Swedish standard) and POST /quotes: what GET /admin/config/pricing serves, what is stored after a save, and the radius
 * a lock really uses (priceLock.maxMeters; no priceLock when the radius is 0).
 */

type Lock = { meters: number; source?: string } | null;
const FIXTURE = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/pickup_lock.json`, "utf8")) as {
  adminRead: { cases: Array<{ name: string; stored: Lock; save?: Lock; storedAfter?: Lock; served: { meters: number } }> };
  radius: { cases: Array<{ name: string; scope?: "standard"; zone: Lock; standard: Lock; save?: { removeKeys?: string[]; pickupLock?: Json }; zoneAfter?: Lock; meters: number; source: string }> };
};

const ROOT_AT = new Date("2026-12-13T10:00:00Z");
const ROOT_PICKUP = { lat: 59.33, lng: 18.06 };
const DROPOFF = { lat: 59.35, lng: 18.08 };
/** 100 m from the root: inside every radius of the fixture but 0. */
const NORTH_100 = { lat: 59.330899, lng: 18.06 };
const router: Router = {
  async route(points: LatLng[]) {
    const distanceMeters = 8000 + Math.round((points[0]!.lat - ROOT_PICKUP.lat) * 1e6);
    return { distanceMeters, durationSeconds: Math.round(distanceMeters / 7.4), source: "osrm" as const };
  },
};

let sim: Sim;
let rider: Rider;
let owner: Admin;
let step = 0;
/** The clock only moves forward, so "live at the root's time" follows the order of the saves. */
const tick = () => (sim.clock.now = new Date(ROOT_AT.getTime() + ++step * 600_000));

const live = async (zoneId: string) => (await sim.db.selectFrom("config_live").select("document").where("doc", "=", "pricing").where("zone_id", "=", zoneId).executeTakeFirst())?.document as Json | undefined;
const storedLock = async (zoneId: string): Promise<Lock> => ((await live(zoneId))?.["pickupLock"] as Lock | undefined) ?? null;
const served = async (query: string) => (await owner.get(`/admin/config/pricing?${query}`)).body["document"]["pickupLock"];
/** Stores exactly `lock` (null = no key) in a scope's live pricing document. */
async function store(scope: "SE" | "Z001", lock: Lock) {
  tick();
  if (scope === "Z001" && (await live("Z001")) === undefined) await sim.publish(owner, "pricing", "Z001", (d) => d);
  if (lock === null) {
    await sim.publish(owner, "pricing", scope, (d) => {
      delete d["pickupLock"];
      return d;
    }, undefined, ["pickupLock"]);
  } else {
    await sim.publish(owner, "pricing", scope, (d) => ({ ...d, pickupLock: lock }));
  }
  expect(await storedLock(scope === "SE" ? "standard-SE" : "Z001")).toEqual(lock);
}
/** The radius a lock 100 m from a fresh root uses, or 0 when nothing locked. */
async function radius(): Promise<number> {
  const rootAt = tick();
  const root = await rider.quote({ pickup: ROOT_PICKUP, dropoff: DROPOFF, stops: [], categoryIds: ["economy"] });
  expect(root.status, JSON.stringify(root.body)).toBe(201);
  sim.clock.now = new Date(rootAt.getTime() + 60_000);
  const res = await rider.quote({ pickup: NORTH_100, dropoff: DROPOFF, stops: [], categoryIds: ["economy"], lockFromQuoteId: root.body["quotes"][0]["quoteId"] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["quotes"][0]["priceLock"]?.["maxMeters"] ?? 0;
}

beforeAll(async () => {
  sim = await Sim.start({ router, now: ROOT_AT });
  rider = await sim.rider(0);
  owner = await sim.owner();
}, 60_000);
afterAll(async () => {
  await sim.stop();
});

describe("fixtures/pickup_lock.json radius", () => {
  it("has the 8 cases", () => expect(FIXTURE.radius.cases).toHaveLength(8));
  for (const c of FIXTURE.radius.cases) {
    it(c.name, async () => {
      await store("SE", c.standard);
      if (c.scope === "standard") {
        // A root priced by the standard itself: Stockholm uses the country standard.
        if ((await live("Z001")) !== undefined) {
          tick();
          const draft = (await owner.get("/admin/config/pricing?zoneId=Z001")).body["version"];
          const back = await owner.post("/admin/config/pricing/use-standard", { zoneId: "Z001", expectedVersion: draft });
          expect(back.status, JSON.stringify(back.body)).toBe(200);
        }
        expect(await served("country=SE")).toEqual({ meters: c.meters, source: c.source });
        expect(await radius()).toBe(c.meters);
        return;
      }
      await store("Z001", c.zone);
      if (c.save) {
        tick();
        const removeKeys = c.save.removeKeys;
        const lock = c.save.pickupLock;
        await sim.publish(owner, "pricing", "Z001", (d) => {
          delete d["pickupLock"];
          return lock ? { ...d, pickupLock: lock } : d;
        }, undefined, removeKeys);
        expect(await storedLock("Z001")).toEqual(c.zoneAfter ?? null);
      }
      expect(await served("zoneId=Z001")).toEqual({ meters: c.meters, source: c.source });
      expect(await radius()).toBe(c.meters);
      // source is never stored.
      expect(JSON.stringify(await live("Z001"))).not.toContain('"source"');
    });
  }
});

describe("fixtures/pickup_lock.json adminRead", () => {
  it("has the 5 cases", () => expect(FIXTURE.adminRead.cases).toHaveLength(5));
  for (const c of FIXTURE.adminRead.cases) {
    it(c.name, async () => {
      // The standard stores nothing, so "absent" reads the default 300.
      await store("SE", null);
      await store("Z001", c.stored);
      if ("save" in c) {
        tick();
        const save = c.save ?? null;
        await sim.publish(owner, "pricing", "Z001", (d) => {
          delete d["pickupLock"];
          return save === null ? d : { ...d, pickupLock: save };
        });
        expect(await storedLock("Z001")).toEqual(c.storedAfter ?? null);
      }
      expect((await served("zoneId=Z001"))["meters"]).toBe(c.served.meters);
      expect(await radius()).toBe(c.served.meters);
    });
  }
});
