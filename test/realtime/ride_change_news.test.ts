import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eastDeg, roadWorld, type RoadWorld } from "../support/roadLines171.js";
import { call, NORRMALM, SODERMALM } from "../support/world.js";

/**
 * contract.json#adminLiveEvents: the admin panel hears of a trip whose places or price changed, so the pages that wait
 * for the stream (no timer while it is open) read it again. Migration 0224.
 */
const MOVED = { address: "250 m east", lat: NORRMALM.lat, lng: NORRMALM.lng + eastDeg(250) };
let w: RoadWorld;
beforeAll(async () => {
  w = await roadWorld();
});
afterAll(async () => {
  await w.close();
});
beforeEach(async () => {
  await w.reset();
});

const news = (tripId: string) => w.database.db.selectFrom("admin_live_events").select(["type", "zone_id"]).where("entity_id", "=", tripId).orderBy("sequence").execute();
/** The news a change adds. */
const added = async (tripId: string, change: () => Promise<unknown>) => {
  const before = (await news(tripId)).length;
  await change();
  return (await news(tripId)).slice(before);
};
const set = (tripId: string, values: Record<string, unknown>) => w.database.db.updateTable("trips").set(values as never).where("trip_id", "=", tripId).execute();
const ONE = [{ type: "trip.changed", zone_id: "Z001" }];

describe("news of a changed trip for the admin panel", () => {
  it("the rider moves the pickup: one trip.changed", async () => {
    const { tripId, version } = await w.accepted();
    expect(await added(tripId, async () => {
      const res = await call(w.app, "PATCH", `/trips/${tripId}`, w.rider(), { expectedVersion: version, pickup: MOVED });
      expect(res.statusCode, res.body).toBe(200);
    })).toEqual(ONE);
  });

  it.each([
    ["the destination", { dropoff: JSON.stringify(MOVED) }],
    ["the stops", { stops: JSON.stringify([MOVED]) }],
    ["the price", { fare_minor: 99_900 }],
    ["places and price together", { dropoff: JSON.stringify(NORRMALM), stops: JSON.stringify([SODERMALM]), fare_minor: 88_800 }],
  ])("%s: one trip.changed", async (_name, values) => {
    const { tripId } = await w.accepted();
    expect(await added(tripId, () => set(tripId, values))).toEqual(ONE);
  });

  it("the same values again, or only the car's position and arrival time: no news", async () => {
    const { tripId } = await w.accepted();
    const row = await w.database.db.selectFrom("trips").select(["pickup", "dropoff", "stops", "fare_minor"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect(await added(tripId, () => set(tripId, { pickup: JSON.stringify(row.pickup), dropoff: JSON.stringify(row.dropoff), stops: JSON.stringify(row.stops), fare_minor: row.fare_minor }))).toEqual([]);
    expect(await added(tripId, async () => {
      await w.moveTo({ lat: NORRMALM.lat + 0.005, lng: NORRMALM.lng });
      await w.advance(30);
    })).toEqual([]);
  });

  it("a status change with a new price is still one trip.changed; a failed payment keeps its own news", async () => {
    const { tripId } = await w.accepted();
    expect(await added(tripId, () => set(tripId, { status: "driver_to_pickup", fare_minor: 77_700 }))).toEqual(ONE);
    expect((await added(tripId, () => set(tripId, { payment_status: "failed" }))).map((e) => e.type)).toEqual(["trip.changed", "payment.failed"]);
  });
});
