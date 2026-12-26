import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { legKey } from "../../src/maps/ownTurns/leg.js";
import { encodePolyline } from "../../src/maps/polyline.js";
import type { LatLng } from "../../src/maps/routing.js";
import { headingView } from "../../src/trips/headingCheck.js";
import { turnsWorld, type TurnsWorld } from "../support/ownTurns.js";
import { eastDeg, FAR } from "../support/roadLines171.js";

/**
 * contract.json#ownTurns.headingCheck (design point 15; the owner 2026-12-26 "Measure along the line he has"): the "not
 * driving to the rider" check measures the metres left along OUR kept line on a leg on our line (Google's speed as
 * before); on a leg on Google's line exactly as before; after our line fell back, Google's line again.
 */
let t: TurnsWorld;
beforeAll(async () => {
  t = await turnsWorld();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});

/** A way to the rider that first goes 1.5 km east, then south, then back west: Google's line goes straight south. */
const east = (metres: number): LatLng => ({ lat: FAR.lat, lng: FAR.lng + eastDeg(metres) });
const detour = (): LatLng[] => [FAR, east(500), east(1000), east(1500), { lat: t.w.NORRMALM.lat, lng: east(1500).lng }, t.w.NORRMALM];

const keepOwn = async (tripId: string, maker: "own" | "google" = "own") => {
  const trip = await t.row(tripId);
  await t.w.database.db.updateTable("trips").set({ turn_line: JSON.stringify({ leg: legKey(trip, "pickup"), maker, line: maker === "own" ? encodePolyline(detour()) : null }) }).where("trip_id", "=", tripId).execute();
};
const notices = async () => (await t.w.database.db.selectFrom("notifications").select("kind").where("kind", "=", "heading_not_to_rider").execute()).length;
/** Five ETA ticks, 30 s apart, the car 300 m further east each time (10 m/s, along our line). */
const driveEast = async () => {
  for (let i = 1; i <= 5; i++) {
    await t.w.moveTo(east(300 * i));
    await t.w.advance(30);
  }
};
const view = async (tripId: string) => {
  const trip = await t.row(tripId);
  return headingView(trip, t.w.clock.now);
};

describe("not driving to the rider, on a leg on our line (point 15)", () => {
  it("a driver who follows our line is heading: no warning, no free cancel", async () => {
    const { tripId } = await t.w.accepted();
    await keepOwn(tripId);
    const before = await notices();
    await driveEast();
    expect(await view(tripId)).toMatchObject({ heading: true, freeCancel: false });
    expect(await notices()).toBe(before);
  });

  it("a driver on our line who does not drive to the rider is warned, as before", async () => {
    const { tripId } = await t.w.accepted();
    await keepOwn(tripId);
    const before = await notices();
    for (let i = 1; i <= 6; i++) {
      await t.w.moveTo(east(0));
      await t.w.advance(30);
    }
    expect(await view(tripId)).toMatchObject({ heading: false, freeCancel: true });
    expect(await notices()).toBeGreaterThan(before);
  });

  it("a leg on Google's line: the same drive east is not heading, as before", async () => {
    const { tripId } = await t.w.accepted();
    await keepOwn(tripId, "google");
    const before = await notices();
    await driveEast();
    expect(await view(tripId)).toMatchObject({ heading: false });
    expect(await notices()).toBeGreaterThan(before);
  });
});
