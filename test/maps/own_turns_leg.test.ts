import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decodePolyline, encodePolyline } from "../../src/maps/polyline.js";
import { OFF, ON, turnsWorld, type TurnsWorld } from "../support/ownTurns.js";
import { FAR, MID } from "../support/roadLines171.js";

/** contract.json#ownTurns: one leg, one maker of the line, kept on the trip; a fall back is for good and always carries a line. */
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

describe("who makes the line of a leg (own turns)", () => {
  it("a leg on our line falls back for good when the route server fails, always with a line", async () => {
    const { tripId } = await t.w.accepted();
    t.isOwn(await t.nav(FAR));
    expect((await t.kept(tripId))?.maker).toBe("own");
    t.fake.state.mode = "error";
    t.isToday(await t.nav(FAR));
    t.fake.state.mode = "ok";
    t.isToday(await t.nav(FAR));
    expect(await t.kept(tripId)).toMatchObject({ maker: "google", line: null });
  });

  it("a leg that began with Google's line stays there when the switch goes on; the next leg is ours", async () => {
    await t.dispatch(OFF);
    const { tripId } = await t.w.accepted();
    t.isToday(await t.nav(FAR));
    await t.dispatch(ON);
    t.isToday(await t.nav(FAR));
    expect(t.fake.state.asks).toHaveLength(0);
    await t.w.database.db.updateTable("trips").set({ status: "in_trip" }).where("trip_id", "=", tripId).execute();
    await t.w.moveTo(t.w.NORRMALM);
    // Our line along Google's booked line (inside the 200 m guard).
    t.fake.state.mode = "straight";
    t.isOwn(await t.nav(t.w.NORRMALM, t.w.SODERMALM));
  });

  it("the switch goes off in the middle of a leg: the answer without it, at once", async () => {
    await t.w.accepted();
    t.isOwn(await t.nav(FAR));
    await t.dispatch(OFF);
    t.isToday(await t.nav(FAR));
    await t.dispatch(ON);
    t.isToday(await t.nav(FAR));
  });

  it("our line farther than 200 m from Google's (the rider map's own distance): the answer without it; nearer: our line", async () => {
    // The owner 2026-12-26 "Use our line only if close": the rider map joins the car to Google's line only up to 200 m
    // (contract.json#googleRoadLines.rider); Ride Check's off-route distance does not count for this.
    await t.w.accepted();
    t.fake.state.east = 260;
    t.isToday(await t.nav(FAR));
    await t.w.reset();
    await t.w.accepted();
    t.fake.state.east = 150;
    t.isOwn(await t.nav(FAR));
    await t.offRouteKm(1);
    t.isOwn(await t.nav(FAR));
  });

  it("no line at all (live traffic off): none, the route server is not asked, and the first answer with a line decides", async () => {
    await t.dispatch({ ...ON, liveTraffic: { on: false } });
    const { tripId } = await t.w.accepted();
    const body = await t.nav(FAR);
    expect(body).toMatchObject({ source: "estimate", routedBy: "none" });
    expect(body.routes[0]!.geometry.coordinates).toEqual([]);
    expect(t.fake.state.asks).toHaveLength(0);
    expect(await t.kept(tripId)).toBeNull();
    await t.dispatch({ ...ON, liveTraffic: { on: true } });
    t.isOwn(await t.nav(FAR));
  });

  it("another asked place than the leg's: none, the route server is not asked", async () => {
    await t.w.accepted();
    expect((await t.nav(FAR, t.w.SODERMALM)).routedBy).toBe("none");
    expect(t.fake.state.asks).toHaveLength(0);
  });

  it("never a line of exactly two points with steps", async () => {
    await t.w.accepted();
    t.fake.state.mode = "straight";
    t.isOwn(await t.nav(FAR));
  });

  it("stops: the route server gets the whole leg, the driver the line and steps up to the asked stop", async () => {
    const { tripId } = await t.w.accepted();
    const stop = { lat: (t.w.NORRMALM.lat + t.w.SODERMALM.lat) / 2, lng: t.w.NORRMALM.lng };
    await t.w.database.db.updateTable("trips").set({ status: "in_trip", stops: JSON.stringify([stop]) as never, eta_route: JSON.stringify({ target: "dropoff", polyline: encodePolyline([t.w.NORRMALM, MID, stop, t.w.SODERMALM]), meters: 4000, seconds: 600, at: t.w.clock.now.toISOString(), offSince: null, calls: 1 }) as never }).where("trip_id", "=", tripId).execute();
    await t.w.moveTo(t.w.NORRMALM);
    // Our line along Google's kept line (inside the 200 m guard).
    t.fake.state.mode = "straight";
    const body = await t.nav(t.w.NORRMALM, stop);
    t.isOwn(body);
    expect(new URL(t.fake.state.asks[0]!, t.fake.url).searchParams.get("radiuses")).toBe("500;500;500");
    expect(body.routes[0]!.legs).toHaveLength(1);
    expect(body.routes[0]!.geometry.coordinates.at(-1)![1]).toBeCloseTo(stop.lat, 5);
    // What is kept is the whole leg.
    expect(decodePolyline((await t.kept(tripId))!.line!).at(-1)!.lat).toBeCloseTo(t.w.SODERMALM.lat, 4);
  });

  it("another driver, or a moved pickup, is a new leg", async () => {
    const { tripId } = await t.w.accepted();
    t.fake.state.mode = "error";
    t.isToday(await t.nav(FAR));
    t.fake.state.mode = "ok";
    await t.w.database.db.updateTable("trips").set({ pickup: JSON.stringify({ ...t.w.NORRMALM, lat: t.w.NORRMALM.lat + 0.0004 }) as never }).where("trip_id", "=", tripId).execute();
    t.isOwn(await t.nav(FAR));
  });
});
