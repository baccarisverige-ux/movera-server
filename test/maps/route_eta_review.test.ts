import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { call } from "../support/world.js";
import { eastDeg, FAR, MID, roadWorld, type RoadWorld } from "../support/roadLines171.js";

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

  // Fable round 5 (owner "Yes, OK" to reversing old tests): the first route of a leg is always allowed (counted);
  // was: refused once the quote used maxCallsPerTrip.
  it("the drive to the pickup is always routed (counted), even with maxCallsPerTrip used by the quote", async () => {
    await w.setRoadLines({ on: true, maxCallsPerTrip: 1, reroutesPerTrip: 8 });
    const { tripId } = await w.accepted();
    expect((await w.trip(tripId)).google_route_calls).toBe(2);
  });

  it("wrong way ON the line (U-turn), driven by the real ETA ticks: a new Google route and a new leg version", async () => {
    const { tripId } = await w.accepted();
    const first = (await w.trip(tripId)).eta_route as { at: string } | null;
    expect(first).not.toBeNull();
    // Toward the pickup first (closer on the line), then back the wrong way past the start of the line.
    await w.moveTo(MID);
    await w.advance(30);
    w.google.calls = 0;
    const back = { lat: FAR.lat + (FAR.lat - MID.lat) * 0.6, lng: FAR.lng };
    for (let i = 0; i < 4; i++) {
      await w.moveTo(back);
      await w.advance(30);
    }
    expect(w.google.calls).toBeGreaterThanOrEqual(1);
    const now = (await w.trip(tripId)).eta_route as { at: string };
    expect(Date.parse(now.at)).toBeGreaterThan(Date.parse(first!.at));
  });

  it("multi-stop: the driver's ask car -> next stop gets the stored road line cut at the stop (never empty)", async () => {
    const { tripId } = await w.accepted();
    const stop = { lat: (MID.lat + w.NORRMALM.lat) / 2, lng: MID.lng };
    const { encodePolyline } = await import("../../src/maps/polyline.js");
    const line = [FAR, MID, stop, w.NORRMALM, w.SODERMALM];
    await w.database.db.updateTable("trips").set({ status: "in_trip", stops: JSON.stringify([stop]) as never, eta_route: JSON.stringify({ target: "dropoff", polyline: encodePolyline(line), meters: 4000, seconds: 600, at: w.clock.now.toISOString(), offSince: null, calls: 1 }) as never }).where("trip_id", "=", tripId).execute();
    await w.moveTo(FAR);
    w.google.calls = 0;
    const body = await w.nav(FAR, stop);
    expect(body.routes[0]!.geometry.coordinates.length).toBeGreaterThan(2);
    const last = body.routes[0]!.geometry.coordinates.at(-1)!;
    expect(Math.abs(last[1]! - stop.lat)).toBeLessThan(0.0005);
    expect(w.google.calls).toBe(0);
  });

  it("round 3: reroutesPerTrip counts re-routes ONLY: 0 = no re-route even with base calls left", async () => {
    await w.setRoadLines({ on: true, maxCallsPerTrip: 4, reroutesPerTrip: 0 });
    const { tripId } = await w.accepted();
    w.google.calls = 0;
    const off = { lat: MID.lat, lng: MID.lng + eastDeg(300) };
    await w.moveTo(off);
    w.wait(61);
    expect((await w.nav(off)).source).not.toBe("google");
    expect(w.google.calls).toBe(0);
    expect((await w.trip(tripId)).google_route_calls).toBe(2);
  });

  it("round 3: the driver's route ask keeps its write when the tick rewrote the follow fields meanwhile", async () => {
    const { tripId } = await w.accepted();
    const { storeCountedRoute, asRoute } = await import("../../src/trips/etaRoute.js");
    const before = await w.database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    const r = asRoute(before.eta_route)!;
    // The ETA tick writes its follow fields (best, offSince) in between.
    await w.database.db.updateTable("trips").set({ eta_route: JSON.stringify({ ...r, best: 123, bestStraight: 100, offSince: w.clock.now.toISOString() }) as never }).where("trip_id", "=", tripId).execute();
    const stored = await storeCountedRoute(w.database.db, before, { ...r, polyline: r.polyline, at: new Date(w.clock.now.getTime() + 1000).toISOString(), calls: r.calls + 1 }, w.driver.id);
    expect(stored).toBe(true);
  });

  // Fable round 4 (blocker): the re-route count is the TRIP's; boarding builds a new eta_route but never restarts it.
  it("round 4: cap 1, one re-route before boarding: the re-route after boarding is refused", async () => {
    await w.setRoadLines({ on: true, maxCallsPerTrip: 4, reroutesPerTrip: 1 });
    const { tripId, version } = await w.accepted();
    const off = { lat: MID.lat, lng: MID.lng + eastDeg(150) };
    await w.moveTo(off);
    w.wait(61);
    expect((await w.nav(off)).source).toBe("google"); // the one re-route
    let v = (await w.step(tripId, "head-to-pickup", version)).json().version;
    await w.moveTo(w.NORRMALM);
    await w.worker.runDue();
    v = (await w.step(tripId, "arrive", v)).json().version;
    await w.advance(20);
    expect((await w.step(tripId, "board", v)).statusCode).toBe(200);
    await w.worker.runDue(); // the first drop-off tick: the booked route (new eta_route object)
    w.google.calls = 0;
    const offTrip = { lat: w.SODERMALM.lat + 0.004, lng: w.SODERMALM.lng + eastDeg(500) };
    await w.moveTo(offTrip);
    w.wait(61);
    const res = await w.nav(offTrip, w.SODERMALM);
    expect(res.source).not.toBe("google");
    expect(w.google.calls).toBe(0);
    for (let i = 0; i < 4; i++) await w.advance(31); // the ETA ticks off the route: no re-route either
    expect(w.google.calls).toBe(0);
  });

  // Fable round 4 (blocker): a driver change keeps the trip's count.
  it("round 4: the trip's re-route count survives an eta_route reset (driver change)", async () => {
    await w.setRoadLines({ on: true, maxCallsPerTrip: 4, reroutesPerTrip: 1 });
    const { tripId } = await w.accepted();
    const off = { lat: MID.lat, lng: MID.lng + eastDeg(150) };
    await w.moveTo(off);
    w.wait(61);
    expect((await w.nav(off)).source).toBe("google");
    // What accept by a new driver does to the stored route: cleared.
    await w.database.db.updateTable("trips").set({ eta_route: null }).where("trip_id", "=", tripId).execute();
    await w.worker.runDue(); // a first pickup route again (not a re-route)
    w.google.calls = 0;
    const off2 = { lat: MID.lat, lng: MID.lng + eastDeg(450) };
    await w.moveTo(off2);
    w.wait(61);
    expect((await w.nav(off2)).source).not.toBe("google");
    expect(w.google.calls).toBe(0);
  });

  // Fable round 4 (risk): the first route of a leg is never a re-route (reroutesPerTrip 0, an estimate quote).
  it("round 4: reroutesPerTrip 0 and no booked route: the first drop-off route still goes out", async () => {
    await w.setRoadLines({ on: true, maxCallsPerTrip: 4, reroutesPerTrip: 0 });
    const { tripId, version } = await w.accepted();
    await w.database.db.updateTable("trips").set({ route_polyline: null }).where("trip_id", "=", tripId).execute();
    let v = (await w.step(tripId, "head-to-pickup", version)).json().version;
    await w.moveTo(w.NORRMALM);
    await w.worker.runDue();
    v = (await w.step(tripId, "arrive", v)).json().version;
    await w.advance(20);
    expect((await w.step(tripId, "board", v)).statusCode).toBe(200);
    w.google.calls = 0;
    w.wait(61);
    await w.worker.runDue();
    await w.advance(31);
    expect(w.google.calls).toBeGreaterThan(0);
    expect(((await w.trip(tripId)).eta_route as { target?: string } | null)?.target).toBe("dropoff");
  });

  // Fable round 5 (blocker): re-routes never eat the base allowance; a new driver always gets his pickup route.
  it("round 5: 2 re-routes, then a driver change: the new driver gets a Google pickup route", async () => {
    await w.setRoadLines({ on: true, maxCallsPerTrip: 2, reroutesPerTrip: 8 });
    const { tripId } = await w.accepted();
    for (const m of [150, 450]) {
      const off = { lat: MID.lat, lng: MID.lng + eastDeg(m) };
      await w.moveTo(off);
      w.wait(61);
      expect((await w.nav(off)).source).toBe("google");
    }
    // What a new driver's accept does to the stored route: cleared.
    await w.database.db.updateTable("trips").set({ eta_route: null }).where("trip_id", "=", tripId).execute();
    w.google.calls = 0;
    w.wait(61);
    await w.moveTo({ lat: MID.lat, lng: MID.lng + eastDeg(460) });
    await w.advance(31);
    expect(w.google.calls).toBe(1);
    expect(((await w.trip(tripId)).eta_route as { target?: string } | null)?.target).toBe("pickup");
  });

  it("round 5: a 4th driver after 3 driver changes still gets a pickup route", async () => {
    await w.setRoadLines({ on: true, maxCallsPerTrip: 2, reroutesPerTrip: 1 });
    const { tripId } = await w.accepted();
    for (let i = 0; i < 3; i++) {
      await w.database.db.updateTable("trips").set({ eta_route: null }).where("trip_id", "=", tripId).execute();
      w.google.calls = 0;
      w.wait(61);
      await w.moveTo(MID);
      await w.advance(31);
      expect(w.google.calls, `driver ${i + 2}`).toBe(1);
    }
  });

  // Fable round 6: the safety ceiling (maxCallsPerTrip, default 20) on ALL calls; it stops call 21.
  it("round 6: the safety ceiling stops call 21 (first routes included)", async () => {
    await w.setRoadLines({ on: true, reroutesPerTrip: 8 });
    const { tripId } = await w.accepted();
    const { claimRouteCall, routeCallLimit } = await import("../../src/trips/etaRoute.js");
    await w.database.db.updateTable("trips").set({ google_route_calls: 19 }).where("trip_id", "=", tripId).execute();
    const first = routeCallLimit(false, { reroutesPerTrip: 8, maxCallsPerTrip: 20 });
    expect(await claimRouteCall(w.database.db, tripId, w.driver.id, first)).toBe(true); // call 20
    expect(await claimRouteCall(w.database.db, tripId, w.driver.id, first)).toBe(false); // call 21
    expect((await w.trip(tripId)).google_route_calls).toBe(20);
    // Through the real path: a new leg's first route is held at the ceiling too.
    await w.database.db.updateTable("trips").set({ eta_route: null }).where("trip_id", "=", tripId).execute();
    w.google.calls = 0;
    w.wait(61);
    await w.moveTo(MID);
    await w.advance(31);
    expect(w.google.calls).toBe(0);
  });

  // Fable round 6: the claim and the re-route count are ONE update: parallel asks at 7 of 8 make exactly 1 call.
  it("round 6: parallel re-route claims at 7 of 8 make exactly 1 call", async () => {
    const { tripId } = await w.accepted();
    const { claimRouteCall, routeCallLimit } = await import("../../src/trips/etaRoute.js");
    await w.database.db.updateTable("trips").set({ route_reroutes: 7, google_route_calls: 9 }).where("trip_id", "=", tripId).execute();
    const limit = routeCallLimit(true, { reroutesPerTrip: 8, maxCallsPerTrip: 20 });
    const claims = await Promise.all(Array.from({ length: 6 }, () => claimRouteCall(w.database.db, tripId, w.driver.id, limit)));
    expect(claims.filter(Boolean)).toHaveLength(1);
    const row = await w.database.db.selectFrom("trips").select(["route_reroutes", "google_route_calls"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect(row).toEqual({ route_reroutes: 8, google_route_calls: 10 });
  });

  // Fable round 7: a call Google ANSWERED counts under the ceiling even when its store loses the race (another writer
  // changed the trip's route during the call). Only a call that was never made gives its slot back.
  it("round 7: a Google call whose store loses the race still counts under the ceiling", async () => {
    const { tripId } = await w.accepted();
    const before = (await w.trip(tripId)).google_route_calls;
    w.google.calls = 0;
    // During the Google call the ETA tick (another writer) stores a different route: this answer loses the store.
    w.google.during = async () => {
      const row = await w.database.db.selectFrom("trips").select("eta_route").where("trip_id", "=", tripId).executeTakeFirstOrThrow();
      const r = row.eta_route as Record<string, unknown>;
      await w.database.db.updateTable("trips").set({ eta_route: JSON.stringify({ ...r, at: new Date(w.clock.now.getTime() - 5000).toISOString(), polyline: "_p~iF~ps|U_ulLnnqC" }) as never }).where("trip_id", "=", tripId).execute();
    };
    const off = { lat: MID.lat, lng: MID.lng + eastDeg(300) };
    await w.moveTo(off);
    w.wait(61);
    await w.nav(off);
    w.google.during = undefined;
    expect(w.google.calls).toBe(1);
    expect((await w.trip(tripId)).google_route_calls, "the answered call is counted").toBe(before + 1);
  });
});
