import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { encodePolyline } from "../../src/maps/polyline.js";
import { haversineKm } from "../../src/maps/routing.js";
import { eastDeg, FAR, MID, roadWorld, type RoadWorld } from "../support/roadLines171.js";

/**
 * v0.18.171 (contract.json#googleRoadLines.navigation / trust / offRouteRule / calls / spacing / atCap; Rules
 * plan/PLAN-0.18.171-google-road-lines.md 3.2-3.5): GET /routes/driving on the driver's own active trip leg.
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

const first = (body: Awaited<ReturnType<RoadWorld["nav"]>>) => {
  const [lng, lat] = body.routes[0]!.geometry.coordinates[0]!;
  return { lat: lat!, lng: lng! };
};
const metres = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => haversineKm(a, b) * 1000;

describe("GET /routes/driving road lines (v0.18.171)", () => {
  it("stored and within 50 m: the stored line cut at the car, 0 calls", async () => {
    const { tripId } = await w.accepted();
    w.google.calls = 0;
    const near = { lat: MID.lat, lng: MID.lng + eastDeg(30) };
    await w.moveTo(near);
    const body = await w.nav(near);
    expect(body.code).toBe("Ok");
    expect(body.source).toBe("stored");
    expect(w.google.calls).toBe(0);
    // Cut: the line starts on the route next to the car (not back at FAR where the route was asked).
    expect(metres(first(body), MID)).toBeLessThan(5);
    expect(body.routes[0]!.distance).toBeLessThan(metres(FAR, w.NORRMALM) * 0.6);
    expect((await w.trip(tripId)).google_route_calls).toBe(2);
  });

  it("car 120 m off the line: 1 Google call, stored as eta_route, and the next ETA tick makes 0 calls", async () => {
    const { tripId } = await w.accepted();
    const before = await w.trip(tripId);
    w.google.calls = 0;
    const off = { lat: MID.lat, lng: MID.lng + eastDeg(120) };
    await w.moveTo(off);
    w.wait(61);
    const body = await w.nav(off);
    expect(body.source).toBe("google");
    expect(w.google.calls).toBe(1);
    const after = await w.trip(tripId);
    expect(after.google_route_calls).toBe(before.google_route_calls + 1);
    expect((after.eta_route as { polyline: string }).polyline).toBe(encodePolyline([off, { lat: w.NORRMALM.lat, lng: w.NORRMALM.lng }]));
    await w.moveTo(off);
    await w.advance(30);
    expect(w.google.calls).toBe(1);
  });

  it("an asked point 400 m from the stored fix: the Google call starts at the stored fix", async () => {
    const { tripId } = await w.accepted();
    const fix = { lat: MID.lat, lng: MID.lng + eastDeg(120) };
    await w.moveTo(fix);
    // Past the 60 s rule, so the trust rule (not the spacing) decides the origin.
    const stored = (await w.trip(tripId)).eta_route as Record<string, unknown>;
    await w.database.db.updateTable("trips").set({ eta_route: JSON.stringify({ ...stored, at: new Date(w.clock.now.getTime() - 61_000).toISOString() }) }).where("trip_id", "=", tripId).execute();
    w.google.calls = 0;
    w.google.asked = [];
    const body = await w.nav({ lat: fix.lat, lng: fix.lng + eastDeg(400) });
    expect(body.source).toBe("google");
    expect(w.google.calls).toBe(1);
    expect(metres(w.google.asked[0]![0]!, fix)).toBeLessThan(1);
    expect(metres(first(body), fix)).toBeLessThan(1);
  });

  it("driver position older than 120 s: the stored line cut from the asked point, 0 calls, nothing written", async () => {
    const { tripId } = await w.accepted();
    const before = await w.trip(tripId);
    w.google.calls = 0;
    w.wait(200);
    const asked = { lat: MID.lat, lng: MID.lng + eastDeg(120) };
    const body = await w.nav(asked);
    expect(body).toMatchObject({ code: "Ok", source: "stored" });
    expect(w.google.calls).toBe(0);
    expect(metres(first(body), MID)).toBeLessThan(5);
    const after = await w.trip(tripId);
    expect(after.eta_route).toEqual(before.eta_route);
    expect(after.google_route_calls).toBe(before.google_route_calls);
  });

  it("a DB error in the daily budget: stored, 0 calls, status 200 (review #345)", async () => {
    const { tripId } = await w.accepted();
    const before = await w.trip(tripId);
    const off = { lat: MID.lat, lng: MID.lng + eastDeg(120) };
    await w.moveTo(off);
    w.wait(61);
    w.google.calls = 0;
    await w.database.db.schema.alterTable("google_routes_budget").renameTo("google_routes_budget_gone").execute();
    try {
      const body = await w.nav(off);
      expect(body).toMatchObject({ code: "Ok", source: "stored" });
      expect(w.google.calls).toBe(0);
    } finally {
      await w.database.db.schema.alterTable("google_routes_budget_gone").renameTo("google_routes_budget").execute();
    }
    expect((await w.trip(tripId)).google_route_calls).toBe(before.google_route_calls);
  });

  it("an asked point 100 m from the stored fix (trusted): the Google call starts at the asked point", async () => {
    const { tripId } = await w.accepted();
    const fix = { lat: MID.lat, lng: MID.lng + eastDeg(120) };
    await w.moveTo(fix);
    const stored = (await w.trip(tripId)).eta_route as Record<string, unknown>;
    await w.database.db.updateTable("trips").set({ eta_route: JSON.stringify({ ...stored, at: new Date(w.clock.now.getTime() - 61_000).toISOString() }) }).where("trip_id", "=", tripId).execute();
    w.google.calls = 0;
    w.google.asked = [];
    const asked = { lat: fix.lat, lng: fix.lng + eastDeg(100) };
    const body = await w.nav(asked);
    expect(body.source).toBe("google");
    expect(w.google.calls).toBe(1);
    expect(metres(w.google.asked[0]![0]!, asked)).toBeLessThan(1);
  });

  it("a ride queued behind the current trip A: A's stored line, 0 calls (review #345 M1)", async () => {
    const { tripId } = await w.accepted();
    await w.database.db.insertInto("riders").values({ rider_id: "rider_queued_345", phone: "+46700000345" }).onConflict((oc) => oc.doNothing()).execute();
    await w.database.db.executeQuery(sql`insert into trips select (jsonb_populate_record(null::trips, to_jsonb(t) || jsonb_build_object('trip_id', gen_random_uuid()::text, 'rider_id', 'rider_queued_345', 'next_after_trip_id', t.trip_id, 'created_at', t.created_at + interval '1 minute', 'eta_route', null, 'quote_id', null))).* from trips t where t.trip_id = ${tripId}`.compile(w.database.db));
    w.google.calls = 0;
    const near = { lat: MID.lat, lng: MID.lng + eastDeg(30) };
    await w.moveTo(near);
    w.wait(61);
    const body = await w.nav(near);
    expect(body.source).toBe("stored");
    expect(w.google.calls).toBe(0);
    expect(metres(first(body), MID)).toBeLessThan(5);
  });

  it("a free driver holding a booked ride for later: estimate, 0 calls, nothing written (review #345 M1)", async () => {
    const { tripId } = await w.accepted();
    await w.database.db.updateTable("trips").set({ kind: "scheduled", reservation: JSON.stringify({ held: true }) }).where("trip_id", "=", tripId).execute();
    const before = await w.trip(tripId);
    w.google.calls = 0;
    const off = { lat: MID.lat, lng: MID.lng + eastDeg(120) };
    await w.moveTo(off);
    w.wait(61);
    const body = await w.nav(off);
    expect(body).toMatchObject({ code: "Ok", source: "estimate" });
    expect(w.google.calls).toBe(0);
    const after = await w.trip(tripId);
    expect(after.eta_route).toEqual(before.eta_route);
    expect(after.google_route_calls).toBe(before.google_route_calls);
  });

  it("the ETA tick follows the route GET /routes/driving stored during the tick, no estimate (review #345 M2)", async () => {
    const { tripId } = await w.accepted();
    const stored = (await w.trip(tripId)).eta_route as Record<string, unknown>;
    // A stored route with 0 s makes the tick ask Google again (speed 0), past the 60 s rule.
    await w.database.db.updateTable("trips").set({ eta_route: JSON.stringify({ ...stored, seconds: 0, at: new Date(w.clock.now.getTime() - 61_000).toISOString() }) }).where("trip_id", "=", tripId).execute();
    const callsBefore = (await w.trip(tripId)).google_route_calls;
    const now = { lat: MID.lat, lng: MID.lng };
    const winner = { target: "pickup", polyline: encodePolyline([now, { lat: w.NORRMALM.lat, lng: w.NORRMALM.lng }]), meters: 650, seconds: 130, at: w.clock.now.toISOString(), offSince: null, calls: 2 };
    w.google.calls = 0;
    w.google.during = async () => {
      await w.database.db.updateTable("trips").set({ eta_route: JSON.stringify(winner) }).where("trip_id", "=", tripId).execute();
    };
    await w.moveTo(now);
    await w.advance(30);
    w.google.during = undefined;
    const after = await w.trip(tripId);
    expect(w.google.calls).toBe(1);
    expect((after.eta as { source: string }).source).toBe("google");
    expect((after.eta_route as { polyline: string }).polyline).toBe(winner.polyline);
    // Fable round 7 (owner "Yes, OK" to reversing old tests): Google WAS called, so the tick's slot stays counted
    // under the safety ceiling (was: given back, only the winner's write counted).
    expect(after.google_route_calls).toBe(callsBefore + 1);
  });

  it("no active trip: 0 calls and nothing written", async () => {
    const off = { lat: MID.lat, lng: MID.lng + eastDeg(120) };
    await w.moveTo(off);
    const body = await w.nav(off);
    expect(body).toMatchObject({ code: "Ok", source: "estimate" });
    // route-eta-2026-12-01 (contract.json#routeEtaEverywhere.neverStraight): no road line = no geometry, never a straight join.
    expect(body.routes[0]!.geometry.coordinates).toHaveLength(0);
    expect(w.google.calls).toBe(0);
    const written = await w.database.db.selectFrom("trips").select("trip_id").where("eta_route", "is not", null).where("status", "not like", "cancelled%").execute();
    expect(written).toHaveLength(0);
  });

  it("cache hit: a Google answer that lost the write is not asked again", async () => {
    const { tripId } = await w.accepted();
    w.google.calls = 0;
    const off = { lat: MID.lat, lng: MID.lng + eastDeg(120) };
    await w.moveTo(off);
    w.wait(61);
    // The ETA tick wins the same need while Google answers: a route far away, taken 2 min ago.
    const elsewhere = JSON.stringify({ target: "pickup", polyline: encodePolyline([{ lat: 59.35, lng: 18.2 }, { lat: 59.36, lng: 18.2 }]), meters: 1000, seconds: 200, at: new Date(w.clock.now.getTime() - 120_000).toISOString(), offSince: null, calls: 1 });
    w.google.during = async () => {
      await w.database.db.updateTable("trips").set({ eta_route: elsewhere }).where("trip_id", "=", tripId).execute();
    };
    const lost = await w.nav(off);
    expect(lost.source).toBe("google");
    expect(w.google.calls).toBe(1);
    // The loser wrote nothing. Fable round 7 (owner "Yes, OK"): its Google call stays counted (was: counted nothing).
    const after = await w.trip(tripId);
    expect(after.eta_route).toEqual(JSON.parse(elsewhere));
    expect(after.google_route_calls).toBe(3);
    w.google.during = undefined;
    const again = await w.nav(off);
    expect(w.google.calls).toBe(1);
    expect(again.routes[0]!.geometry.coordinates).toEqual(lost.routes[0]!.geometry.coordinates);
  });

  it("the 60 s rule is read from eta_route.at", async () => {
    const { tripId } = await w.accepted();
    w.google.calls = 0;
    const off = { lat: MID.lat, lng: MID.lng + eastDeg(120) };
    await w.moveTo(off);
    const stored = (await w.trip(tripId)).eta_route as Record<string, unknown>;
    await w.database.db.updateTable("trips").set({ eta_route: JSON.stringify({ ...stored, at: new Date(w.clock.now.getTime() - 30_000).toISOString() }) }).where("trip_id", "=", tripId).execute();
    const soon = await w.nav(off);
    expect(soon.source).toBe("stored");
    expect(w.google.calls).toBe(0);
    await w.database.db.updateTable("trips").set({ eta_route: JSON.stringify({ ...stored, at: new Date(w.clock.now.getTime() - 61_000).toISOString() }) }).where("trip_id", "=", tripId).execute();
    const later = await w.nav(off);
    expect(later.source).toBe("google");
    expect(w.google.calls).toBe(1);
  });

  it("the 5th need makes 0 Google calls (counter 4, the quote counted as 1) and answers stored", async () => {
    const { tripId } = await w.accepted();
    // The quote (Google) and the drive to the pickup (the first ETA tick).
    expect((await w.trip(tripId)).google_route_calls).toBe(2);
    w.google.calls = 0;
    for (const metresEast of [120, 240]) {
      const off = { lat: MID.lat, lng: MID.lng + eastDeg(metresEast) };
      await w.moveTo(off);
      w.wait(61);
      expect((await w.nav(off)).source).toBe("google");
    }
    expect(w.google.calls).toBe(2);
    expect((await w.trip(tripId)).google_route_calls).toBe(4);
    // route-eta-2026-12-01 (owner "More Google calls"): the cap is now 4 + 8 re-routes; the trip is put at 12.
    // Fable round 5: the cap is the trip's re-route count (8), not google_route_calls.
    await w.database.db.updateTable("trips").set({ google_route_calls: 12, route_reroutes: 8 }).where("trip_id", "=", tripId).execute();
    w.google.calls = 0;
    const fifth = { lat: MID.lat, lng: MID.lng + eastDeg(400) };
    await w.moveTo(fifth);
    w.wait(61);
    const body = await w.nav(fifth);
    expect(body).toMatchObject({ code: "Ok", source: "stored" });
    expect(w.google.calls).toBe(0);
    expect((await w.trip(tripId)).google_route_calls).toBe(12);
  });

  it("roadLines off: estimate, no call", async () => {
    try {
      const { tripId } = await w.accepted();
      await w.setRoadLines({ on: false });
      await w.database.db.updateTable("trips").set({ eta_route: null }).where("trip_id", "=", tripId).execute();
      w.google.calls = 0;
      const off = { lat: MID.lat, lng: MID.lng + eastDeg(120) };
      await w.moveTo(off);
      const body = await w.nav(off);
      expect(body).toMatchObject({ code: "Ok", source: "estimate" });
      expect(w.google.calls).toBe(0);
    } finally {
      await w.setRoadLines({});
    }
  });
});
