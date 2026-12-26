import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { alongRoute, decodePolyline } from "../../src/maps/polyline.js";
import { SERVER_METERS, SERVER_SECONDS } from "../support/fakeRouteServer.js";
import { OFF, turnsWorld, type TurnsWorld } from "../support/ownTurns.js";
import { FAR, MID } from "../support/roadLines171.js";

/**
 * contract.json#ownTurns: in GET /routes/driving the driver's line and its turn steps come from our own route server when
 * its address is set, the zone's switch is on, every point is inside one of the three areas and it answers in time; in
 * every other case the answer is the one without it. A pretend route server on this machine; no real server is asked.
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

describe("the driver's line and turns from our own route server", () => {
  it("switch on, inside the area: our line and steps, with the kept Google metres and seconds of the leg", async () => {
    const { tripId } = await t.w.accepted();
    const google = (await t.row(tripId)).eta_route as { polyline: string; meters: number; seconds: number };
    await t.w.moveTo(MID);
    const calls = t.w.google.calls;
    const body = await t.nav(MID);
    t.isOwn(body);
    expect(body).toMatchObject({ code: "Ok", source: "stored" });
    const left = alongRoute(decodePolyline(google.polyline), MID).remainingMeters;
    expect(body.routes[0]!.distance).toBe(Math.round(left));
    expect(body.routes[0]!.duration).toBe(Math.round(left / (google.meters / google.seconds)));
    // The line is the road the route server answered.
    expect(body.routes[0]!.geometry.coordinates[1]![0]).toBeCloseTo(t.road(0).lng, 5);
    expect(t.w.google.calls).toBe(calls);
    // Nothing of our line in the route the ETA follows.
    expect(((await t.row(tripId)).eta_route as { polyline: string }).polyline).toBe(google.polyline);
  });

  it("the route server's own metres and seconds of the way are in no answer and in no row", async () => {
    const { tripId } = await t.w.accepted();
    const body = await t.nav(FAR);
    t.isOwn(body);
    await t.w.advance(30);
    const text = JSON.stringify(body) + JSON.stringify(await t.row(tripId));
    expect(text).not.toContain(String(SERVER_METERS));
    expect(text).not.toContain(String(SERVER_SECONDS));
    for (const step of body.routes[0]!.legs.flatMap((leg) => leg.steps)) expect(step).not.toHaveProperty("duration");
    // The length of the piece of road a step stands for stays.
    expect(body.routes[0]!.legs[0]!.steps[0]!["distance"]).toBe(321);
  });

  it("the ask carries a radius for every point, the steps and the whole line", async () => {
    await t.w.accepted();
    await t.nav(FAR);
    expect(t.fake.state.asks).toHaveLength(1);
    const url = new URL(t.fake.state.asks[0]!, t.fake.url);
    expect(url.pathname).toBe(`/route/v1/driving/${FAR.lng.toFixed(6)},${FAR.lat.toFixed(6)};${t.w.NORRMALM.lng.toFixed(6)},${t.w.NORRMALM.lat.toFixed(6)}`);
    expect(url.searchParams.get("radiuses")).toBe("500;500");
    expect(url.searchParams.get("steps")).toBe("true");
    expect(url.searchParams.get("overview")).toBe("full");
    expect(url.searchParams.get("geometries")).toBe("geojson");
  });

  it("switch off ({ on: false }): the answer without it, the route server is not asked", async () => {
    await t.dispatch(OFF);
    await t.w.reset();
    await t.w.accepted();
    t.isToday(await t.nav(FAR));
    expect(t.fake.state.asks).toHaveLength(0);
  });

  it("switch missing: ON (the owner 2026-12-26 \"Don't start it off, start it on\"): our line and steps", async () => {
    await t.dispatch({});
    await t.w.reset();
    await t.w.accepted();
    t.isOwn(await t.nav(FAR));
  });

  it("a point outside the three areas: the answer without it, the route server is not asked", async () => {
    const { tripId } = await t.w.accepted();
    // Uppsala: outside the outline of the county and its margin.
    const outside = { lat: 59.8586, lng: 17.6389 };
    await t.w.moveTo(outside);
    t.w.wait(61);
    t.isToday(await t.nav(outside));
    expect(t.fake.state.asks).toHaveLength(0);
    expect((await t.kept(tripId))?.maker).toBe("google");
  });

  it.each(["error", "no_segment", "empty", "not_json", "hang"] as const)("the route server fails (%s): the answer without it, soon, and the leg stays there", async (mode) => {
    await t.w.accepted();
    t.fake.state.mode = mode;
    const from = performance.now();
    t.isToday(await t.nav(FAR));
    expect(performance.now() - from).toBeLessThan(2000);
    t.fake.state.mode = "ok";
    t.fake.state.asks = [];
    t.isToday(await t.nav(FAR));
    expect(t.fake.state.asks).toHaveLength(0);
  });
});
