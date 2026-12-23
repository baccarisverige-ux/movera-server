import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { insertTrip } from "../support/seed.js";

/**
 * Job 34 A3 (CONTRACT.md §3.3; owner 2026-12-22): the zone's Radar limits by the driver's state.
 */
let sim: Sim;
let rider: Rider;
let owner: Admin;
let a: Driver;
const db = () => sim.db;

/** He has `n` open Radar offers of other rides. */
async function has(n: number): Promise<void> {
  await db().deleteFrom("offers").where("driver_id", "=", a.id).execute();
  for (let i = 0; i < n; i++) {
    const tripId = await insertTrip(db(), rider.id, { status: "completed" });
    await db().insertInto("offers").values({ offer_id: `off_rl_${tripId}`, trip_id: tripId, driver_id: a.id, kind: "radar", status: "open", round: 1, group_id: null, reason_code: null, currency: "SEK", fare_minor: 10_000, driver_earnings_minor: 8_000, pickup_meters: 100, pickup_eta_seconds: 60, sent_at: sim.clock.now, expires_at: new Date(sim.clock.now.getTime() + 3_600_000), answered_at: null, decline_reason: null }).execute();
  }
}
const state = (moving: boolean) => db().updateTable("driver_locations").set({ moving }).where("driver_id", "=", a.id).execute();
const radarApp = (r: Json) => sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, offers: { ...(doc["offers"] as Json | undefined), radarApp: { fullOn: true, full: 8, fullLockWhileDriving: true, popupOn: true, popup: 2, popupSplitByDriving: false, popupWhileDriving: 1, ...r } } }));
const openOf = async () => (await db().selectFrom("offers").select("offer_id").where("driver_id", "=", a.id).where("status", "=", "open").execute()).length;

let tripId = "";
/** A new ride is shown on Radar: does he get it? */
async function gets(): Promise<boolean> {
  if (tripId) await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
  tripId = (await rider.book()).tripId;
  await sim.tick();
  return (await db().selectFrom("offers").select("kind").where("trip_id", "=", tripId).where("driver_id", "=", a.id).executeTakeFirst())?.kind === "radar";
}

beforeAll(async () => {
  sim = await Sim.start({});
  rider = await sim.rider(0);
  a = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
  await sim.publish(owner, "dispatch", "Z001", (doc) => ({ ...doc, start: { ...(doc["start"] as Json | undefined), mode: "radar" }, radar: { ...(doc["radar"] as Json), on: true }, exclusive: { ...(doc["exclusive"] as Json), on: false } }));
});
afterAll(async () => {
  await sim.stop();
});
beforeEach(async () => {
  await a.moveTo(PLACES.nearSergels);
  await radarApp({});
});

describe("how many open Radar offers a driver may have", () => {
  it.each([
    ["stopped: the list", false, {}, 8],
    ["driving, no rider: the cards", true, {}, 2],
    ["driving, own number while driving", true, { popupSplitByDriving: true }, 1],
    ["driving, list not locked", true, { fullLockWhileDriving: false }, 8],
    ["stopped, list off: the cards", false, { fullOn: false }, 2],
    ["the zone's own numbers, stopped", false, { full: 5 }, 5],
    ["the zone's own numbers, driving", true, { popup: 4 }, 4],
    ["a wrong saved number reads as the standard", false, { full: "many" }, 8],
  ] as Array<[string, boolean, Json, number]>)("%s", async (_name, moving, rules, max) => {
    if (typeof rules["full"] === "string") {
      const row = await db().selectFrom("config_live").select("document").where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").executeTakeFirstOrThrow();
      const doc = row.document as Json;
      await db().updateTable("config_live").set({ document: JSON.stringify({ ...doc, offers: { ...doc["offers"], radarApp: { ...doc["offers"]["radarApp"], ...rules } } }) }).where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").execute();
    } else await radarApp(rules);
    await state(moving);
    await has(max - 1);
    expect(await gets(), `with ${max - 1} open he gets one more`).toBe(true);
    await state(moving);
    await has(max);
    expect(await gets(), `with ${max} open he does not`).toBe(false);
  });

  it("list and cards off: no Radar at all, but he still gets an Exclusive", async () => {
    await radarApp({ fullOn: false, popupOn: false });
    await state(false);
    await has(0);
    expect(await gets()).toBe(false);
    await sim.publish(owner, "dispatch", "Z001", (doc) => ({ ...doc, start: { ...(doc["start"] as Json), mode: "exclusive" }, exclusive: { ...(doc["exclusive"] as Json), on: true } }));
    try {
      await gets();
      expect((await db().selectFrom("offers").select("kind").where("trip_id", "=", tripId).where("driver_id", "=", a.id).execute()).map((o) => o.kind)).toEqual(["exclusive"]);
    } finally {
      await sim.publish(owner, "dispatch", "Z001", (doc) => ({ ...doc, start: { ...(doc["start"] as Json), mode: "radar" }, exclusive: { ...(doc["exclusive"] as Json), on: false } }));
    }
  });

  it("a place gets free: he is asked in a later round of the same search", async () => {
    await state(true);
    await has(2);
    expect(await gets()).toBe(false);
    await db().updateTable("offers").set({ status: "declined", answered_at: sim.clock.now }).where("offer_id", "=", (await db().selectFrom("offers").select("offer_id").where("driver_id", "=", a.id).where("status", "=", "open").executeTakeFirstOrThrow()).offer_id).execute();
    for (let i = 0; i < 12; i++) await sim.advance(10);
    expect((await db().selectFrom("offers").select("kind").where("trip_id", "=", tripId).where("driver_id", "=", a.id).execute()).length).toBeGreaterThan(0);
  });

  it("he starts to drive with more open: none is taken back, he only gets no new one", async () => {
    await state(false);
    await has(6);
    await state(true);
    expect(await gets()).toBe(false);
    expect(await openOf()).toBe(6);
  });

  it("an old position counts as stopped", async () => {
    await state(true);
    await has(2);
    await db().updateTable("driver_locations").set({ measured_at: new Date(sim.clock.now.getTime() - 400_000), received_at: sim.clock.now, stale_until: new Date(sim.clock.now.getTime() + 3_600_000) } as never).where("driver_id", "=", a.id).execute();
    expect(await gets()).toBe(true);
  });
});
