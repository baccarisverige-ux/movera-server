import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LatLng, Router } from "../../src/maps/routing.js";
import { Sim, type Admin, type Json, type Rider } from "./harness.js";

/**
 * v0.18.222 (owner 2026-12-13, per-key fallback; contract.json#pickupLock): the radius of a lock is read from the pricing
 * document that priced the ROOT: its own stored pickupLock.meters, else the COUNTRY STANDARD's stored value (the standard
 * as it was live when the root was made), else 300. The admin GET shows the same with its source (own | standard |
 * default), never stored. One test per fallback step, quote side and admin side.
 */

const ROOT_AT = new Date("2026-12-13T10:00:00Z");
const ROOT_PICKUP = { lat: 59.33, lng: 18.06 };
const DROPOFF = { lat: 59.35, lng: 18.08 };
/** 100 m north of the root (inside 120, 150 and 300). */
const NORTH_100 = { lat: 59.330899, lng: 18.06 };
/** 140 m north (inside 150 and 300, beyond 120). */
const NORTH_140 = { lat: 59.331259, lng: 18.06 };

const router: Router = {
  async route(points: LatLng[]) {
    const distanceMeters = 8000 + Math.round((points[0]!.lat - ROOT_PICKUP.lat) * 1e6);
    return { distanceMeters, durationSeconds: Math.round(distanceMeters / 7.4), source: "osrm" as const };
  },
};

let sim: Sim;
let rider: Rider;
let owner: Admin;

const economy = (body: Json): Json => (body["quotes"] as Json[]).find((q) => q["categoryId"] === "economy")!;
/** The radius the server used for a lock 100 m (or `pin`) from a fresh root, or null when it did not lock. */
let step = 0;
async function lockedMaxMeters(pin: LatLng = NORTH_100, between?: () => Promise<void>): Promise<number | null> {
  // The clock only moves forward (each root 10 minutes after the last), so "live when the root was made" is real order.
  const rootAt = new Date(ROOT_AT.getTime() + ++step * 600_000);
  sim.clock.now = rootAt;
  const root = await rider.quote({ pickup: ROOT_PICKUP, dropoff: DROPOFF, stops: [], categoryIds: ["economy"] });
  expect(root.status, JSON.stringify(root.body)).toBe(201);
  sim.clock.now = new Date(rootAt.getTime() + 30_000);
  await between?.();
  sim.clock.now = new Date(rootAt.getTime() + 60_000);
  const res = await rider.quote({ pickup: pin, dropoff: DROPOFF, stops: [], categoryIds: ["economy"], lockFromQuoteId: economy(root.body)["quoteId"] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return economy(res.body)["priceLock"]?.["maxMeters"] ?? null;
}
const setRadius = (scope: "SE" | "Z001", meters: number | null) =>
  meters === null
    ? sim.publish(owner, "pricing", scope, (d) => {
        delete d["pickupLock"];
        return d;
      }, undefined, ["pickupLock"])
    : sim.publish(owner, "pricing", scope, (d) => ({ ...d, pickupLock: { meters } }));
const served = async (query: string) => (await owner.get(`/admin/config/pricing?${query}`)).body["document"]["pickupLock"];
const stored = async (zoneId: string) => (await sim.db.selectFrom("config_live").select("document").where("doc", "=", "pricing").where("zone_id", "=", zoneId).executeTakeFirst())?.document as Json | undefined;

beforeAll(async () => {
  sim = await Sim.start({ router, now: ROOT_AT });
  rider = await sim.rider(0);
  owner = await sim.owner();
  // Stockholm gets its own pricing document (a copy of what prices it now), so both levels exist.
  if ((await stored("Z001")) === undefined) await sim.publish(owner, "pricing", "Z001", (d) => d);
  expect(await stored("Z001")).toBeDefined();
  expect(await stored("standard-SE")).toBeDefined();
}, 60_000);
afterAll(async () => {
  await sim.stop();
});

describe("the radius: own → country standard → 300", () => {
  it("step 1: the zone's own stored value wins over the standard's (own 120, standard 0)", async () => {
    await setRadius("SE", 0);
    await setRadius("Z001", 120);
    expect(await lockedMaxMeters()).toBe(120);
    expect(await lockedMaxMeters(NORTH_140)).toBeNull();
    expect(await served("zoneId=Z001")).toEqual({ meters: 120, source: "own" });
    expect(await served("country=SE")).toEqual({ meters: 0, source: "own" });
    // source is never stored.
    expect((await stored("Z001"))!["pickupLock"]).toEqual({ meters: 120 });
  });

  it("step 2: the zone stores none → the country standard's value (standard 0 = off everywhere in the country)", async () => {
    await setRadius("Z001", null);
    expect((await stored("Z001"))!).not.toHaveProperty("pickupLock");
    expect(await lockedMaxMeters()).toBeNull();
    expect(await served("zoneId=Z001")).toEqual({ meters: 0, source: "standard" });
    await setRadius("SE", 150);
    expect(await lockedMaxMeters(NORTH_140)).toBe(150);
    expect(await served("zoneId=Z001")).toEqual({ meters: 150, source: "standard" });
  });

  it("step 3: neither stores one → 300", async () => {
    await setRadius("SE", null);
    expect((await stored("standard-SE"))!).not.toHaveProperty("pickupLock");
    expect(await lockedMaxMeters()).toBe(300);
    expect(await served("zoneId=Z001")).toEqual({ meters: 300, source: "default" });
    expect(await served("country=SE")).toEqual({ meters: 300, source: "default" });
  });

  it("the standard is read as it was live when the root was made (a later change does not move a running root)", async () => {
    await setRadius("SE", 150);
    expect(await lockedMaxMeters(NORTH_140, () => setRadius("SE", 0).then(() => undefined))).toBe(150);
    // A root made after the change reads the new value.
    expect(await lockedMaxMeters()).toBeNull();
  });

  it("a zone priced by the standard itself (Use country standard): the standard's own value, source standard", async () => {
    await setRadius("SE", 150);
    const draft = (await owner.get("/admin/config/pricing?zoneId=Z001")).body["version"];
    const back = await owner.post("/admin/config/pricing/use-standard", { zoneId: "Z001", expectedVersion: draft });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(await stored("Z001")).toBeUndefined();
    expect(await lockedMaxMeters(NORTH_140)).toBe(150);
    expect(await served("zoneId=Z001")).toEqual({ meters: 150, source: "standard" });
  });
});
