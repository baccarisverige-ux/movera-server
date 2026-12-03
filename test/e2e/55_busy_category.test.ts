import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Driver, type Json, type Rider } from "./harness.js";

/**
 * v0.18.200 (contract.json#busyCategory; owner 2026-12-03 "Busy but still can book", "V1 grey Busy pill"): every quote
 * says Quote.availability per category; busy = no free online driver of that category with a fresh fix in the zone; a
 * booked ride is never busy; booking a busy category is NOT refused (the search runs as normal).
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let a: Driver;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

const byCat = (res: { body: Json }): Record<string, Json> => Object.fromEntries((res.body["quotes"] as Json[]).map((q) => [q["categoryId"], q]));

describe("v0.18.200 busy category", () => {
  it("no driver online: every live quote is busy (pickupEtaSeconds null), and a busy category can still be booked", async () => {
    const res = await rider.quote();
    expect(res.status).toBe(201);
    for (const q of res.body["quotes"] as Json[]) {
      expect(q["availability"]).toBe("busy");
      expect(q["pickupEtaSeconds"]).toBeNull();
    }
    const { tripId, trip } = await rider.book({ categoryId: "economy" });
    expect(trip["status"]).toBe("searching");
    await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
  });

  it("one driver online: his categories are available with an ETA, the others busy", async () => {
    a = await sim.driver(1, PLACES.nearSergels);
    const own = ((await sim.db.selectFrom("drivers").select("category_ids").where("driver_id", "=", a.id).executeTakeFirstOrThrow()).category_ids as string[]);
    const quotes = byCat(await rider.quote());
    expect(own.length).toBeGreaterThan(0);
    let busySeen = false;
    for (const [cat, q] of Object.entries(quotes)) {
      if (q["pickupEtaSeconds"] === null) {
        expect(q["availability"], cat).toBe("busy");
        busySeen = true;
      } else {
        expect(q["availability"], cat).toBe("available");
      }
    }
    expect(quotes["economy"]!["availability"]).toBe(own.includes("economy") ? "available" : "busy");
    expect(busySeen || own.length >= Object.keys(quotes).length).toBe(true);
  });

  it("a booked ride is never busy, even with nobody online", async () => {
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).execute();
    const at = new Date(sim.clock.now.getTime() + 3 * 3600_000).toISOString();
    const res = await rider.quote({ kind: "scheduled", scheduledAt: at });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    for (const q of res.body["quotes"] as Json[]) expect(q["availability"]).toBe("available");
    const live = await rider.quote();
    for (const q of live.body["quotes"] as Json[]) expect(q["availability"]).toBe("busy");
  });
});
