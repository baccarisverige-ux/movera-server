import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decodePolyline } from "../../src/maps/polyline.js";
import { call } from "../support/world.js";
import { eastDeg, MID, roadWorld, type RoadWorld } from "../support/roadLines171.js";

/**
 * Fable round 5 (coordinator: an END-TO-END trip scenario before every hand-off). One trip from quote to drop-off:
 * quote -> book -> match -> drive to pickup with 1 wrong-way re-route -> driver change (eta_route cleared, as a new
 * driver's accept does) -> the new driver's pickup route -> board -> drop-off route -> 1 more re-route -> arrive.
 * After every step: the stored leg has more than 2 road points, its version only grows on a change, the rider's ETA
 * source is google, re-routes are counted per trip, and the re-route cap is respected.
 */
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

describe("e2e trip scenario (route + ETA)", () => {
  it("quote to drop-off: road line always, version grows, google ETA, re-routes per trip, cap kept", async () => {
    w.google.bend = true;
    await w.setRoadLines({ on: true, maxCallsPerTrip: 2, reroutesPerTrip: 2 });
    const { tripId, version } = await w.accepted();
    let lastVersion = 0;
    const check = async (step: string, opts: { changed?: boolean; reroutes: number }) => {
      const row = await w.database.db.selectFrom("trips").select(["eta_route", "route_reroutes"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
      const leg = row.eta_route as { polyline: string; at: string } | null;
      expect(leg, step).not.toBeNull();
      expect(decodePolyline(leg!.polyline).length, `${step}: road points`).toBeGreaterThan(2);
      const read = (await call(w.app, "GET", `/trips/${tripId}`, w.rider())).json();
      const legVersion = (read.leg?.version as number | undefined) ?? 0;
      if (opts.changed) expect(legVersion, `${step}: version grows`).toBeGreaterThan(lastVersion);
      else expect(legVersion, `${step}: version kept`).toBeGreaterThanOrEqual(lastVersion);
      lastVersion = legVersion;
      expect(read.eta?.source, `${step}: ETA source`).toBe("google");
      expect(row.route_reroutes, `${step}: re-routes (per trip)`).toBe(opts.reroutes);
    };
    await check("accepted: pickup route", { changed: true, reroutes: 0 });

    // 1 wrong-way re-route on the way to the pickup.
    const off = { lat: MID.lat, lng: MID.lng + eastDeg(200) };
    await w.moveTo(off);
    w.wait(61);
    expect((await w.nav(off)).source).toBe("google");
    await w.advance(30);
    await check("re-route 1 (to pickup)", { changed: true, reroutes: 1 });

    // Driver change: a new driver's accept clears the stored route; he must get a pickup route (never refused).
    await w.database.db.updateTable("trips").set({ eta_route: null }).where("trip_id", "=", tripId).execute();
    lastVersion = 0;
    w.wait(61);
    await w.moveTo(MID);
    await w.advance(31);
    await check("new driver: pickup route", { changed: true, reroutes: 1 });

    // Board: the drop-off leg (the booked Google route).
    let v = (await w.step(tripId, "head-to-pickup", version)).json().version;
    await w.moveTo(w.NORRMALM);
    await w.worker.runDue();
    v = (await w.step(tripId, "arrive", v)).json().version;
    await w.advance(20);
    const board = await w.step(tripId, "board", v);
    expect(board.statusCode, board.body).toBe(200);
    await w.worker.runDue();
    await w.advance(31);

    // 1 more re-route on the way to the drop-off: still counted on the TRIP (2 = the cap).
    const offTrip = { lat: (w.NORRMALM.lat + w.SODERMALM.lat) / 2, lng: w.NORRMALM.lng + eastDeg(600) };
    await w.moveTo(offTrip);
    w.wait(61);
    expect((await w.nav(offTrip, w.SODERMALM)).source).toBe("google");
    await w.advance(30);
    await check("re-route 2 (to drop-off)", { changed: true, reroutes: 2 });

    // The cap (2 re-routes per trip) is respected: no 3rd Google call.
    w.google.calls = 0;
    const off3 = { lat: offTrip.lat, lng: offTrip.lng + eastDeg(500) };
    await w.moveTo(off3);
    w.wait(61);
    expect((await w.nav(off3, w.SODERMALM)).source).not.toBe("google");
    for (let i = 0; i < 3; i++) {
      await w.moveTo(off3); // a fresh fix each tick (no stale ETA)
      await w.advance(31);
    }
    expect(w.google.calls).toBe(0);
    await check("at the cap: the stored line kept", { reroutes: 2 });

    // Arrive near the drop-off: still a road line and a google ETA.
    await w.moveTo({ lat: w.SODERMALM.lat + 0.001, lng: w.SODERMALM.lng });
    await w.advance(31);
    await check("arriving", { reroutes: 2 });
  });
});
