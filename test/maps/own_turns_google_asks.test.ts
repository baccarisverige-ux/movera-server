import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { alongRoute, decodePolyline } from "../../src/maps/polyline.js";
import { OFF, ON, turnsWorld, type TurnsWorld } from "../support/ownTurns.js";
import { FAR, MID } from "../support/roadLines171.js";

/**
 * contract.json#ownTurns: Google is not asked more often because of our line. "Off the line" is measured against the line
 * the driver was given, in GET /routes/driving and in the ETA tick; a leg on Google's line is as before.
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

describe("off the line, asked of Google (own turns)", () => {
  /** A leg with its first line; the Google calls start at zero, past the 60 s between two asks. */
  const leg = async () => {
    const made = await t.w.accepted();
    const body = await t.nav(FAR);
    t.w.wait(61);
    t.w.google.calls = 0;
    return { ...made, body };
  };

  it("GET /routes/driving, on our line, one street beside Google's: Google is not asked", async () => {
    await leg();
    for (const lat of [FAR.lat - 0.002, MID.lat, MID.lat - 0.002]) {
      await t.w.moveTo(t.road(lat));
      t.isOwn(await t.nav(t.road(lat)));
      t.w.wait(61);
    }
    expect(t.w.google.calls).toBe(0);
  });

  it("GET /routes/driving, off our line and off Google's: Google is asked once, and our new line is followed after it", async () => {
    await leg();
    const off = t.road(MID.lat, 150);
    await t.w.moveTo(off);
    t.isOwn(await t.nav(off));
    expect(t.w.google.calls).toBe(1);
    t.w.wait(61);
    await t.w.moveTo(t.road(MID.lat - 0.002));
    t.isOwn(await t.nav(t.road(MID.lat - 0.002)));
    expect(t.w.google.calls).toBe(1);
  });

  it("GET /routes/driving, a leg on Google's line: 120 m beside it asks Google, as before", async () => {
    await t.dispatch(OFF);
    await leg();
    await t.w.moveTo(t.road(MID.lat));
    t.isToday(await t.nav(t.road(MID.lat)));
    expect(t.w.google.calls).toBe(1);
  });

  it("GET /routes/driving, a leg that fell back is on Google's line again", async () => {
    await leg();
    t.fake.state.mode = "error";
    await t.w.moveTo(t.road(MID.lat));
    await t.nav(t.road(MID.lat));
    expect(t.w.google.calls).toBe(0);
    await t.w.moveTo(t.road(MID.lat));
    await t.nav(t.road(MID.lat));
    expect(t.w.google.calls).toBe(1);
  });

  const drive = async (metres: number) => {
    for (const lat of [FAR.lat - 0.002, FAR.lat - 0.003, FAR.lat - 0.004, FAR.lat - 0.005]) {
      await t.w.moveTo(t.road(lat, metres));
      await t.w.advance(30);
    }
  };

  /** Our line 180 m beside Google's (inside the 200 m guard), and the zone's off-route distance 100 m. */
  const near = async (own = true) => {
    t.fake.state.east = 180;
    await t.dispatch({ ...(own ? ON : OFF), liveTraffic: { on: true, offRouteMeters: 100 } });
  };

  it("the ETA tick, on our line 180 m beside Google's (off-route 100 m): Google is not asked, the time still comes from Google's line", async () => {
    await near();
    const { tripId } = await leg();
    const before = (await t.row(tripId)).eta_route as { polyline: string; meters: number; seconds: number };
    await drive(0);
    expect(t.w.google.calls).toBe(0);
    const after = await t.row(tripId);
    const left = alongRoute(decodePolyline(before.polyline), t.road(FAR.lat - 0.005)).remainingMeters;
    expect((after.eta as { distanceMeters: number }).distanceMeters).toBe(Math.round(left));
    expect((after.eta_route as { polyline: string }).polyline).toBe(before.polyline);
    expect(after.route_reroutes).toBe(0);
  });

  it("the ETA tick, off our line and off Google's: Google is asked, as before", async () => {
    await near();
    await leg();
    await drive(300);
    expect(t.w.google.calls).toBe(1);
  });

  it("the ETA tick, a leg on Google's line: 180 m beside it (off-route 100 m) asks Google, as before", async () => {
    await near(false);
    await leg();
    await drive(0);
    expect(t.w.google.calls).toBe(1);
  });

  it("the ETA tick, driving our line the wrong way asks Google, as before", async () => {
    await near();
    await leg();
    await t.w.moveTo(t.road(MID.lat));
    await t.w.advance(30);
    for (const lat of [MID.lat + 0.003, MID.lat + 0.004, MID.lat + 0.005]) {
      await t.w.moveTo(t.road(lat));
      await t.w.advance(30);
    }
    expect(t.w.google.calls).toBe(1);
  });
});
