import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { call } from "../support/world.js";
import { eastDeg, MID, roadWorld, type RoadWorld } from "../support/roadLines171.js";

// route-eta-2026-12-01 (Fable review): the real ETA tick's location event carries legVersion; a separate re-route
// allowance (allowed until the cap, then refused); GET /routes/driving answers the active leg only for its own target.
let w: RoadWorld;
beforeAll(async () => {
  w = await roadWorld();
});
afterAll(async () => {
  await w.close();
});
beforeEach(async () => {
  await w.reset();
  await w.setRoadLines({ on: true, maxCallsPerTrip: 4, reroutesPerTrip: 8 });
});

describe("route-eta review (server)", () => {
  it("the location event of a real tick carries eta.legVersion = the stored route's version", async () => {
    const { tripId } = await w.accepted();
    const stored = (await w.trip(tripId)).eta_route as { at: string } | null;
    expect(stored).not.toBeNull();
    const events = (await call(w.app, "GET", `/trips/${tripId}/events?after=0`, w.rider())).json().items as Array<{ kind: string; eta?: { legVersion?: number } }>;
    const location = events.filter((e) => e.kind === "location").at(-1);
    expect(location?.eta?.legVersion).toBe(Math.floor(Date.parse(stored!.at) / 1000));
  });

  it("re-routes: a separate allowance; allowed until maxCallsPerTrip + reroutesPerTrip, then refused (stored)", async () => {
    await w.setRoadLines({ on: true, maxCallsPerTrip: 2, reroutesPerTrip: 1 });
    const { tripId } = await w.accepted();
    expect((await w.trip(tripId)).google_route_calls).toBe(2); // quote + pickup, under maxCallsPerTrip
    w.google.calls = 0;
    const first = { lat: MID.lat, lng: MID.lng + eastDeg(150) };
    await w.moveTo(first);
    w.wait(61);
    expect((await w.nav(first)).source).toBe("google"); // the one re-route
    const second = { lat: MID.lat, lng: MID.lng + eastDeg(400) };
    await w.moveTo(second);
    w.wait(61);
    expect((await w.nav(second)).source).toBe("stored"); // refused: cap 3 reached
    expect(w.google.calls).toBe(1);
    expect((await w.trip(tripId)).google_route_calls).toBe(3);
  });

  it("GET /routes/driving to another destination: no Google call, no geometry (destination mode)", async () => {
    await w.accepted();
    w.google.calls = 0;
    const off = { lat: MID.lat, lng: MID.lng + eastDeg(300) };
    await w.moveTo(off);
    const body = await w.nav(off, { lat: 59.40, lng: 17.95 });
    expect(body.source).toBe("estimate");
    expect(body.routes[0]!.geometry.coordinates).toEqual([]);
    expect(w.google.calls).toBe(0);
  });

  it("the drive to the pickup counts under maxCallsPerTrip only (the re-route allowance never pays for it)", async () => {
    await w.setRoadLines({ on: true, maxCallsPerTrip: 1, reroutesPerTrip: 8 });
    const { tripId } = await w.accepted();
    // The Google quote used the 1 call: no pickup call even with 8 re-routes left.
    expect((await w.trip(tripId)).google_route_calls).toBe(1);
  });
});
