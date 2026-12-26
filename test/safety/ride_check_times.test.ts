import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { buildApp } from "../../src/app.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { buildWorkerConfig } from "../../src/jobs/workerConfig.js";
import { encodePolyline } from "../../src/maps/polyline.js";
import { EstimateRouter } from "../../src/maps/routing.js";
import { giveOpenQuestionsTime } from "../../src/safety/rideCheck.js";
import { bookAndAccept, drive, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Ride Check times and false alarms (owner order 2026-12-22): a stop of 15 minutes is found, and the server does not ask
 * when nothing is wrong. "holds" = a rule from before that must stay so with 15 minutes / 5 km.
 * The server runs like the live one: no road router (app.ts: EstimateRouter), so the off-route check has straight lines.
 */
let sim: Sim;
let rider: Rider;
let driver: Driver;
let admin: Admin;

const MINUTES = 15;
const MOVING = { lat: 59.3285, lng: 18.0668 };
const STILL = { lat: 59.32345, lng: 18.0692 };
const DROP = PLACES.medborgar;

type SentFix = { lat: number; lng: number; accuracy: number; measuredAt: string; moving?: boolean; speedMps?: number; resentAt?: string };
const iso = () => sim.clock.now.toISOString();
const fixAt = (at: { lat: number; lng: number }, more: Partial<SentFix> = {}): SentFix => ({ lat: at.lat, lng: at.lng, accuracy: 5, measuredAt: iso(), ...more });
const pass = (seconds: number) => {
  sim.clock.now = new Date(sim.clock.now.getTime() + seconds * 1000);
};
async function send(fix: SentFix): Promise<void> {
  const res = await driver.post("/driver/location", { fixes: [fix] });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  await sim.tick();
}
/** One send every 10 s for `seconds`; `make` gives the fix of each send. */
async function sends(seconds: number, make: (first: boolean) => SentFix): Promise<void> {
  for (let t = 0; t <= seconds; t += 10) {
    if (t > 0) pass(10);
    await send(make(t === 0));
  }
}
/** The phone has no new GPS position and sends its last one again; `mark` = today's app builds (resentAt). */
async function repeated(seconds: number, mark: boolean, more: Partial<SentFix> = {}, at = STILL): Promise<void> {
  const real = fixAt(at, { moving: false, speedMps: 0, ...more });
  await sends(seconds, (first) => (first || !mark ? real : { ...real, resentAt: iso() }));
}
const asked = async (tripId: string) => (await sim.db.selectFrom("ride_checks").select(["side", "trigger", "origin"]).where("trip_id", "=", tripId).where("origin", "=", "server").orderBy("side").execute()).map((r) => `${r.side}:${r.trigger}`);
const BOTH = (trigger: string) => [`driver:${trigger}`, `rider:${trigger}`];
const cases = async (tripId: string) => (await sim.db.selectFrom("incidents").select(["kind", "ride_check"]).where("trip_id", "=", tripId).where("kind", "=", "ride_check").execute()).length;
const settings = (change: Json) => sim.publish(admin, "driver_app_config", "Z001", (doc) => ({ ...doc, rideCheck: { ...(doc["rideCheck"] ?? {}), ...change } }));

/** Rider on board, boarded long ago, the car under way on the straight line. */
async function onTrip(options: { dropoff?: Json; boardedMinutes?: number } = {}): Promise<string> {
  pass(3600);
  await driver.moveTo(PLACES.nearSergels);
  const { tripId } = await bookAndAccept(sim, rider, driver, options.dropoff ? { dropoff: options.dropoff } : {});
  await drive(driver, tripId, "in_trip");
  // The car drives on (a fix every 30 s) until the rider has been on board long enough.
  const end = (options.boardedMinutes ?? MINUTES + 1) * 60;
  for (let t = 0; t < end; t += 30) {
    pass(30);
    await driver.moveTo(t % 60 === 0 ? MOVING : { lat: MOVING.lat + 0.001, lng: MOVING.lng });
    await sim.tick();
  }
  pass(35);
  expect(await asked(tripId)).toEqual([]);
  return tripId;
}

beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  driver = await sim.driver(1);
  sim.driverApps.delete(driver);
  admin = await sim.owner();
  await settings({ stopMinutes: MINUTES });
});
afterAll(async () => {
  await sim?.stop();
});
afterEach(async () => {
  await settings({ on: true, stopMinutes: MINUTES, endFarMeters: 500, offRouteKm: 2 });
  const open = await sim.db.selectFrom("trips").select("trip_id").where("driver_id", "=", driver.id).where("status", "not in", ["completed", "cancelled_by_admin", "cancelled_by_rider", "cancelled_by_driver", "no_show", "expired"]).execute();
  for (const { trip_id } of open) {
    await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("trip_id", "=", trip_id).execute();
    await sim.db.deleteFrom("timers").where("ref_id", "like", `${trip_id}%`).execute();
  }
  await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", driver.id).execute();
});

describe("the trap: 15 minutes, seen only as one repeated GPS fix (both must be asked)", () => {
  it("the car stands still 16 min, the repeated fix has no resentAt (an app build without the mark)", async () => {
    const tripId = await onTrip();
    await repeated(16 * 60, false);
    expect(await asked(tripId)).toEqual(BOTH("long_stop"));
  });

  it("holds: the car stands still 16 min, the repeated fix carries resentAt (today's builds, country 20 min)", async () => {
    const tripId = await onTrip();
    await repeated(16 * 60, true);
    expect(await asked(tripId)).toEqual(BOTH("long_stop"));
  });

  it("a zone with 30 min (allowed by the range): the car stands still 32 min, repeated fix with resentAt", async () => {
    await settings({ stopMinutes: 30 });
    const tripId = await onTrip({ boardedMinutes: 31 });
    await repeated(32 * 60, true);
    expect(await asked(tripId)).toEqual(BOTH("long_stop"));
  });

  it("the country keeps an old position only 10 min (allowed: 5 to 60): the car stands still 16 min, resentAt", async () => {
    const live = await sim.db.selectFrom("config_live").selectAll().where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").executeTakeFirst();
    expect(live).toBeDefined();
    const document = live!.document as Json;
    await sim.db.updateTable("config_live").set({ document: JSON.stringify({ ...document, staleFixMaxMinutes: 10 }) }).where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
    try {
      const tripId = await onTrip();
      await repeated(16 * 60, true);
      expect(await asked(tripId)).toEqual(BOTH("long_stop"));
    } finally {
      await sim.db.updateTable("config_live").set({ document: JSON.stringify(document) }).where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
    }
  });

  it("holds: the phone gives new positions at the same place for 16 min", async () => {
    const tripId = await onTrip();
    await sends(16 * 60, () => fixAt(STILL));
    expect(await asked(tripId)).toEqual(BOTH("long_stop"));
  });

  it("holds: 14 min is not yet a long stop (traffic jam, red light, queue)", async () => {
    const tripId = await onTrip();
    await sends(14 * 60, () => fixAt(STILL));
    expect(await asked(tripId)).toEqual([]);
  });
});

describe("only rough positions on a trip (LOC-5, Fable order A4)", () => {
  // A wide position is heard but never replaces the car's place: driver_locations keeps the last good place and its time
  // while the newest width is stored in accuracy. The same-place reader keys on that frozen place, so only its width rule
  // (src/safety/rideCheckServer.ts, accuracy over MAX_ACCURACY_M) keeps it from counting a stop that nobody measured.
  it("16 min of positions 300 m wide, the car standing or not: no long stop is asked", async () => {
    const tripId = await onTrip();
    await sends(16 * 60, () => fixAt(STILL, { accuracy: 300 }));
    expect(await asked(tripId)).toEqual([]);
  });

  it("16 min of positions 300 m wide that wander around: no long stop and no off route is asked", async () => {
    const tripId = await onTrip();
    let n = 0;
    await sends(16 * 60, () => fixAt({ lat: STILL.lat + ((n++ % 5) - 2) * 0.002, lng: STILL.lng }, { accuracy: 300 }));
    expect(await asked(tripId)).toEqual([]);
  });
});

describe("the phone of a standing car sends an old position: nothing but the ride check changes", () => {
  const silent = async (tripId: string) => (await sim.db.selectFrom("trips").select("driver_silent_alert").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).driver_silent_alert;

  it("holds: a phone that goes silent during a ride: no long stop, and the silent-driver alert after 30 minutes", async () => {
    const tripId = await onTrip();
    await send(fixAt(STILL));
    for (let minute = 1; minute <= 29; minute++) {
      pass(60);
      await sim.tick();
    }
    expect(await silent(tripId)).toBeNull();
    pass(120);
    await sim.tick();
    expect(await silent(tripId)).toMatchObject({ kind: "driver_silent" });
    expect(await asked(tripId)).toEqual([]);
  });

  it("a position too old to be stored: the long stop is asked, received_at stands still and the silent-driver alert still comes", async () => {
    const tripId = await onTrip();
    const real = fixAt(STILL, { moving: false, speedMps: 0 });
    await sends(16 * 60, () => real);
    expect(await asked(tripId)).toEqual(BOTH("long_stop"));
    const row = await sim.db.selectFrom("driver_locations").select(["measured_at", "received_at"]).where("driver_id", "=", driver.id).executeTakeFirstOrThrow();
    expect(row.received_at.getTime() - row.measured_at.getTime()).toBeLessThanOrEqual(10 * 60_000);
    await sends(25 * 60, () => real);
    expect(await silent(tripId)).toMatchObject({ kind: "driver_silent" });
  });

  it("an old position of another place or time is not the car standing still", async () => {
    const tripId = await onTrip();
    const real = fixAt(STILL, { moving: false, speedMps: 0 });
    await send(real);
    pass(11 * 60);
    await sends(16 * 60, () => ({ ...real, lat: real.lat + 0.01 }));
    expect(await asked(tripId)).toEqual([]);
  });
});

describe("long stop: false alarms", () => {
  it("one stray speed reading of a standing phone does not hide a long stop", async () => {
    const tripId = await onTrip();
    let n = 0;
    await sends(16 * 60, () => fixAt(STILL, n++ % 30 === 15 ? { moving: true, speedMps: 1.4 } : { moving: false, speedMps: 0 }));
    expect(await asked(tripId)).toEqual(BOTH("long_stop"));
  });

  it("150 m from a middle stop the car already left: a long stop there is asked", async () => {
    const tripId = await onTrip();
    await sim.db.updateTable("trips").set({ stops: JSON.stringify([{ address: "Stop", lat: STILL.lat + 0.00135, lng: STILL.lng }]), stop_visits: JSON.stringify([{ stopIndex: 0, arrivedAt: iso(), leftAt: iso() }]) }).where("trip_id", "=", tripId).execute();
    await sends(16 * 60, () => fixAt(STILL));
    expect(await asked(tripId)).toEqual(BOTH("long_stop"));
  });

  it("tunnel, web app: the GPS froze while the car drove, the browser app stamps the same place with a new time", async () => {
    const tripId = await onTrip();
    await sends(16 * 60, () => fixAt(STILL, { moving: true, speedMps: 20 }));
    expect(await asked(tripId)).toEqual([]);
  });

  it("holds: tunnel, phone app: the repeated fix said the car was moving", async () => {
    const tripId = await onTrip();
    await repeated(16 * 60, false, { moving: true, speedMps: 20 });
    expect(await asked(tripId)).toEqual([]);
  });

  it("holds: within 300 m of the drop-off for 16 min", async () => {
    const tripId = await onTrip();
    await sends(16 * 60, () => fixAt({ lat: DROP.lat + 0.002, lng: DROP.lng }));
    expect(await asked(tripId)).toEqual([]);
  });

  it("holds: at a middle stop the driver arrived at for 16 min", async () => {
    const tripId = await onTrip();
    await sim.db.updateTable("trips").set({ stops: JSON.stringify([{ address: "Stop", ...STILL }]), stop_visits: JSON.stringify([{ index: 0, arrivedAt: iso() }]) }).where("trip_id", "=", tripId).execute();
    await sends(16 * 60, () => fixAt(STILL));
    expect(await asked(tripId)).toEqual([]);
  });

  it("waiting 150 m from a middle stop (nobody tapped 'arrived', too far for the automatic arrival)", async () => {
    const tripId = await onTrip();
    await sim.db.updateTable("trips").set({ stops: JSON.stringify([{ address: "Stop", lat: STILL.lat + 0.00135, lng: STILL.lng }]) }).where("trip_id", "=", tripId).execute();
    await sends(16 * 60, () => fixAt(STILL));
    expect(await asked(tripId)).toEqual([]);
  });

  it("holds: the server (or the phone's network) was away 5 min: the same old fix starts the count again, no early alarm", async () => {
    const tripId = await onTrip();
    const real = fixAt(STILL, { moving: false, speedMps: 0 });
    await sends(9 * 60, (first) => (first ? real : { ...real, resentAt: iso() }));
    pass(5 * 60);
    await sends(5 * 60, () => ({ ...real, resentAt: iso() }));
    expect(await asked(tripId)).toEqual([]);
  });
});

describe("off route: false alarms", () => {
  // A road that swings about 4 km west of the straight line, as motorways, bridges, airports and ferries do.
  const ROAD = [PLACES.sergels, { lat: 59.3285, lng: 17.995 }, { lat: 59.319, lng: 17.995 }, DROP];
  it("the car is exactly on the road route kept with the trip (Google's line), but the check uses a straight line", async () => {
    const tripId = await onTrip();
    await sim.db.updateTable("trips").set({ route_polyline: encodePolyline(ROAD) }).where("trip_id", "=", tripId).execute();
    await sends(60, () => fixAt(ROAD[1]!));
    expect(await asked(tripId)).toEqual([]);
  });

  it("one single wrong GPS position 4 km away, the next ones are right", async () => {
    const tripId = await onTrip();
    await send(fixAt({ lat: STILL.lat, lng: 18.14 }, { accuracy: 40 }));
    pass(35);
    await send(fixAt(STILL));
    expect(await asked(tripId)).toEqual([]);
  });

  it("a new destination during the ride: the car has not moved, and is at once 'off' the line pickup to new drop-off", async () => {
    const east = { address: "Nacka", lat: 59.3326, lng: 18.2 };
    const tripId = await onTrip({ dropoff: east });
    // Half way to the east, on the route.
    const here = { lat: 59.3326, lng: 18.13 };
    await sends(60, () => fixAt(here));
    expect(await asked(tripId)).toEqual([]);
    // The rider's new destination is accepted: routeChange.ts sets the new drop-off, clears the kept route and writes
    // route_change accepted + answeredAt (so the trip now starts from where the car is, D14).
    await sim.db.updateTable("trips").set({ dropoff: JSON.stringify({ address: "South", lat: 59.27, lng: 18.0649 }), planned_route: null, route_polyline: null, route_change: JSON.stringify({ status: "accepted", answeredAt: iso() }) }).where("trip_id", "=", tripId).execute();
    pass(35);
    await sends(30, () => fixAt(here));
    expect(await asked(tripId)).toEqual([]);
  });

  it("two positions in a row off the road line are asked", async () => {
    const tripId = await onTrip();
    await sim.db.updateTable("trips").set({ route_polyline: encodePolyline(ROAD) }).where("trip_id", "=", tripId).execute();
    // About 3 km east of the road.
    await sends(40, () => fixAt({ lat: 59.3285, lng: 18.125 }));
    expect(await asked(tripId)).toEqual(BOTH("off_route"));
  });

  it("no road line: asked only when farther from the drop-off than the pickup was, by more than 2 km", async () => {
    const tripId = await onTrip();
    // 2 km north of the pickup, then 2.5 km north of it.
    await sends(40, () => fixAt({ lat: PLACES.sergels.lat + 0.0175, lng: PLACES.sergels.lng }));
    expect(await asked(tripId)).toEqual([]);
    await sends(40, () => fixAt({ lat: PLACES.sergels.lat + 0.0225, lng: PLACES.sergels.lng }));
    expect(await asked(tripId)).toEqual(BOTH("off_route"));
  });

  it("no road line, the rider turns the ride around: the place of the car at the change counts, so it is not off", async () => {
    const tripId = await onTrip({ dropoff: { address: "Nacka", lat: 59.3326, lng: 18.2 } });
    const here = { lat: 59.3326, lng: 18.16 };
    await sends(40, () => fixAt(here));
    await sim.db.updateTable("trips").set({ dropoff: JSON.stringify({ address: "West", lat: 59.3326, lng: 18.03 }), route_polyline: null, eta_route: null, planned_route: null, route_change: JSON.stringify({ status: "accepted", answeredAt: iso() }) }).where("trip_id", "=", tripId).execute();
    pass(35);
    await sends(40, () => fixAt(here));
    expect(await asked(tripId)).toEqual([]);
  });

  it("no road line, after a route change: farther from the new drop-off than the car was at the change, by more than 2 km", async () => {
    // The old pickup is 7.5 km from the new drop-off, the car was 2.3 km from it at the change.
    const tripId = await onTrip({ dropoff: { address: "Nacka", lat: 59.3326, lng: 18.2 } });
    await sends(40, () => fixAt({ lat: 59.3326, lng: 18.16 }));
    await sim.db.updateTable("trips").set({ route_polyline: null, eta_route: null, planned_route: null, route_change: JSON.stringify({ status: "accepted", answeredAt: iso() }) }).where("trip_id", "=", tripId).execute();
    pass(35);
    // Back towards the pickup: 5 km from the drop-off.
    await sends(40, () => fixAt({ lat: 59.3326, lng: 18.112 }));
    expect(await asked(tripId)).toEqual(BOTH("off_route"));
  });

  it("after a route change the first new road line is kept; a later re-route does not move it", async () => {
    const tripId = await onTrip();
    const leg = (points: { lat: number; lng: number }[]) => JSON.stringify({ target: "dropoff", polyline: encodePolyline(points), meters: 5000, seconds: 600, at: iso(), offSince: null, calls: 1 });
    await sim.db.updateTable("trips").set({ route_polyline: null, planned_route: null, eta_route: leg(ROAD) }).where("trip_id", "=", tripId).execute();
    await sends(40, () => fixAt(ROAD[1]!));
    expect(await asked(tripId)).toEqual([]);
    const away = { lat: 59.3285, lng: 18.125 };
    await sim.db.updateTable("trips").set({ eta_route: leg([away, DROP]) }).where("trip_id", "=", tripId).execute();
    pass(35);
    await sends(40, () => fixAt(away));
    expect(await asked(tripId)).toEqual(BOTH("off_route"));
  });

  it("holds: a wrong position with bad accuracy (over 50 m) is not used", async () => {
    const tripId = await onTrip();
    await send(fixAt({ lat: STILL.lat, lng: 18.14 }, { accuracy: 200 }));
    expect(await asked(tripId)).toEqual([]);
  });
});

describe("ended far from the destination, with 5 km", () => {
  // About 9 km east of the drop-off.
  const FAR = { lat: DROP.lat, lng: 18.235 };
  const nearRoute = async (tripId: string) => {
    await settings({ endFarMeters: 5000, offRouteKm: 20 });
    return tripId;
  };
  const complete = async (tripId: string) => {
    const res = await driver.command(tripId, "complete");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await sim.tick();
  };

  it("holds: ended 9 km away asks both; 3 km away asks nobody", async () => {
    const far = await nearRoute(await onTrip());
    await send(fixAt(FAR));
    await complete(far);
    expect(await asked(far)).toEqual(BOTH("dropped_far"));
    const near = await nearRoute(await onTrip());
    await send(fixAt({ lat: DROP.lat, lng: DROP.lng + 0.053 }));
    await complete(near);
    expect(await asked(near)).toEqual([]);
  });

  it("no GPS for the last 9 min (tunnel, app closed): the last position is old, the driver ends at the drop-off", async () => {
    const tripId = await nearRoute(await onTrip());
    await send(fixAt(FAR));
    pass(9 * 60);
    await complete(tripId);
    expect(await asked(tripId)).toEqual([]);
  });

  it("the last good position is 2 min old and 9 km away: farther than 5 km + 1 km per minute, asked", async () => {
    const tripId = await nearRoute(await onTrip());
    await send(fixAt(FAR));
    pass(60);
    await send(fixAt(DROP, { accuracy: 900 }));
    pass(60);
    await complete(tripId);
    expect(await asked(tripId)).toEqual(BOTH("dropped_far"));
  });

  it("no good position at all: the server does not ask", async () => {
    const tripId = await nearRoute(await onTrip());
    await sim.db.updateTable("trip_locations").set({ accuracy: 400 }).where("trip_id", "=", tripId).execute();
    await send(fixAt(FAR, { accuracy: 400 }));
    await complete(tripId);
    expect(await asked(tripId)).toEqual([]);
  });

  it("the last position has very bad accuracy (3 km)", async () => {
    const tripId = await nearRoute(await onTrip());
    await send(fixAt({ lat: DROP.lat, lng: 18.17 }, { accuracy: 3000 }));
    await complete(tripId);
    expect(await asked(tripId)).toEqual([]);
  });
});

describe("the card after the ride moved on, and two checks at once", () => {
  it("holds: the car drives on after the question and nobody answers: the safety team gets one case (silence opens a case)", async () => {
    const tripId = await onTrip();
    await sends(16 * 60, () => fixAt(STILL));
    // Asked within the last scans; the car now drives on for 3 minutes.
    expect(await asked(tripId)).toEqual(BOTH("long_stop"));
    for (let i = 0; i < 18; i++) {
      pass(10);
      await send(fixAt(i % 2 ? MOVING : { lat: MOVING.lat + 0.001, lng: MOVING.lng }));
    }
    expect(await cases(tripId)).toBe(1);
  });

  it("holds: the ride ends at the drop-off with the question open and nobody answers: one case", async () => {
    const tripId = await onTrip();
    let guard = 0;
    while ((await asked(tripId)).length === 0 && guard++ < 110) {
      pass(10);
      await send(fixAt(STILL));
    }
    pass(60);
    await send(fixAt(DROP));
    const res = await driver.command(tripId, "complete");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    pass(70);
    await sim.tick();
    expect(await cases(tripId)).toBe(1);
  });

  it("the driver already answered OK to the app's own long-stop card: the server does not ask the driver again", async () => {
    const tripId = await onTrip();
    await sends(14 * 60, () => fixAt(STILL));
    const own = await driver.post(`/driver/trips/${tripId}/ride-check`, { checkId: "app-1", trigger: "long_stop", at: iso(), answer: "ok" });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    await sends(2 * 60, () => fixAt(STILL));
    expect(await asked(tripId)).toEqual(["rider:long_stop"]);
    // The driver's side shows as answered (the driver's app opens no card); the rider's question stays open.
    expect((await rider.trip(tripId))["rideCheck"]["answers"]).toEqual({ driver: "ok" });
    pass(125);
    await sim.tick();
    expect(await cases(tripId)).toBe(1);
  });

  it("both answered OK in the apps' own cards: nobody is asked; when those answers are 10 min old the server asks both", async () => {
    const tripId = await onTrip();
    await sends(14 * 60, () => fixAt(STILL));
    for (const [who, side] of [[driver, "driver"], [rider, "rider"]] as const) {
      expect((await who.post(`/${side}/trips/${tripId}/ride-check`, { checkId: `app-${side}`, trigger: "long_stop", at: iso(), answer: "ok" })).status).toBe(200);
    }
    await sends(8 * 60, () => fixAt(STILL));
    expect(await asked(tripId)).toEqual([]);
    await sends(3 * 60, () => fixAt(STILL));
    expect(await asked(tripId)).toEqual(BOTH("long_stop"));
  });

  it("both answered OK to the server's question: it asks both again 10 minutes after their answers, while the car stands", async () => {
    const tripId = await onTrip();
    await sends(16 * 60, () => fixAt(STILL));
    const { checkId } = (await rider.trip(tripId))["rideCheck"] as { checkId: string };
    for (const [who, side] of [[driver, "driver"], [rider, "rider"]] as const) {
      expect((await who.post(`/${side}/trips/${tripId}/ride-check`, { checkId, trigger: "long_stop", at: iso(), answer: "ok" })).status).toBe(200);
    }
    await sends(9 * 60, () => fixAt(STILL));
    expect(await asked(tripId)).toHaveLength(2);
    await sends(2 * 60, () => fixAt(STILL));
    expect(await asked(tripId)).toHaveLength(4);
  });

  it("holds: a late position after the ride asks nothing", async () => {
    const tripId = await onTrip();
    await send(fixAt(DROP));
    await driver.command(tripId, "complete");
    pass(20);
    await send(fixAt({ lat: DROP.lat, lng: 18.235 }));
    pass(40);
    await sim.tick();
    expect(await asked(tripId)).toEqual([]);
  });
});

describe("the server restarts while the question is open (2 minutes to answer)", () => {
  /** The server process stops; `seconds` later a new one starts on the same database, with the live worker's handlers. */
  const restart = async (seconds: number, whileDown?: () => Promise<void>) => {
    await sim.app.close();
    pass(seconds);
    if (whileDown) await whileDown();
    await giveOpenQuestionsTime(sim.db, sim.clock.now); // as main.ts does at every start
    sim.app = await buildApp({ env: sim.env, logger: false, db: sim.db, clock: () => sim.clock.now, hub: sim.hub });
    await sim.app.listen({ host: "127.0.0.1", port: 0 });
    sim.base = `http://127.0.0.1:${(sim.app.server.address() as AddressInfo).port}/api/v1`;
    const { handlers } = buildWorkerConfig(new EstimateRouter(), { timerLanes: 1, dispatchLanes: 1 });
    sim.worker = new TimerWorker(sim.db, { handlers, logger: { warn: () => undefined, error: (data, message) => sim.timerErrors.push({ data, message }) }, clock: () => sim.clock.now });
  };
  /** The car stands until the server asks; answers the check id. */
  const askedNow = async (tripId: string): Promise<string> => {
    for (let i = 0; i < 110 && (await asked(tripId)).length === 0; i++) {
      pass(10);
      await send(fixAt(STILL));
    }
    expect(await asked(tripId)).toEqual(BOTH("long_stop"));
    return (await rider.trip(tripId))["rideCheck"]["checkId"] as string;
  };
  const ok = (who: Rider | Driver, side: "rider" | "driver", tripId: string, checkId: string) => who.post(`/${side}/trips/${tripId}/ride-check`, { checkId, trigger: "long_stop", at: iso(), answer: "ok" });

  it("holds: a short restart (20 s): the question is still there, both answer OK, no case and no second question", async () => {
    const tripId = await onTrip();
    const checkId = await askedNow(tripId);
    pass(30);
    await restart(20);
    await sim.tick();
    expect((await rider.trip(tripId))["rideCheck"]["checkId"]).toBe(checkId);
    expect((await ok(rider, "rider", tripId, checkId)).status).toBe(200);
    expect((await ok(driver, "driver", tripId, checkId)).status).toBe(200);
    pass(180);
    await sim.tick();
    expect(await cases(tripId)).toBe(0);
    expect(await asked(tripId)).toHaveLength(2);
  });

  it("holds: a short restart and nobody answers: the case opens on time, once", async () => {
    const tripId = await onTrip();
    await askedNow(tripId);
    pass(30);
    await restart(20);
    await sim.tick();
    expect(await cases(tripId)).toBe(0);
    pass(75);
    await sim.tick();
    expect(await cases(tripId)).toBe(1);
  });

  it("the server is down when both press OK and comes back after the answer time: their answers count, no case", async () => {
    const tripId = await onTrip();
    const checkId = await askedNow(tripId);
    pass(30);
    await restart(150, async () => {
      // Nobody can reach the server: the answer does not arrive.
      await expect(ok(rider, "rider", tripId, checkId)).rejects.toThrow();
    });
    // The worker runs the timers that are due at once; the apps' answers arrive just after.
    await sim.tick();
    expect((await ok(rider, "rider", tripId, checkId)).status).toBe(200);
    expect((await ok(driver, "driver", tripId, checkId)).status).toBe(200);
    pass(70);
    await sim.tick();
    expect(await cases(tripId)).toBe(0);
  });

  it("down past the answer time and still nobody answers: the case opens a minute after the start, also when it starts again", async () => {
    const tripId = await onTrip();
    await askedNow(tripId);
    await restart(150);
    await sim.tick();
    expect(await cases(tripId)).toBe(0);
    // A second start 40 s later gives no second minute.
    await restart(40);
    await sim.tick();
    expect(await cases(tripId)).toBe(0);
    pass(21);
    await sim.tick();
    expect(await cases(tripId)).toBe(1);
  });
});

describe("the push texts (contract 0.18.233)", () => {
  it("the reason without any number in en, sv and fr; the rider has its own French word for the ride", async () => {
    const { rideCheckPushBody } = await import("../../src/safety/rideCheckPush.js");
    for (const side of ["rider", "driver"] as const)
      for (const trigger of ["long_stop", "off_route", "dropped_far"])
        for (const language of ["en", "sv", "fr"] as const) expect(rideCheckPushBody(side, trigger, language)).toMatch(/^[^\d]{10,}$/);
    expect(rideCheckPushBody("rider", "dropped_far", "fr")).toBe("Le trajet s'est terminé loin de la destination.");
    expect(rideCheckPushBody("driver", "dropped_far", "fr")).toBe("La course s'est terminée loin de la destination.");
    expect(rideCheckPushBody("rider", "dropped_far", "sv")).toBe("Resan avslutades långt från destinationen.");
  });
});

describe("saved settings", () => {
  it("a zone with nothing saved uses 15 min and 5000 m; saved numbers stay as they are; 20 km is allowed", async () => {
    const { rideCheckSettingsOf, rideCheckProblem } = await import("../../src/trips/onTripSettings.js");
    expect(rideCheckSettingsOf(undefined)).toMatchObject({ stopMinutes: 15, endFarMeters: 5000 });
    expect(rideCheckSettingsOf({ rideCheck: { stopMinutes: 2, endFarMeters: 500 } })).toMatchObject({ stopMinutes: 2, endFarMeters: 500 });
    expect(rideCheckSettingsOf({ rideCheck: { endFarMeters: 20000 } }).endFarMeters).toBe(20000);
    expect(rideCheckProblem({ rideCheck: { endFarMeters: 20001 } })).toBe("rideCheck.endFarMeters must be a number from 100 to 20000");
  });
  it("the admin row 'Unexpected long stop' is switched off in the zone (stopCheckOn), the server asks anyway", async () => {
    await settings({ stopCheckOn: false });
    const tripId = await onTrip();
    await sends(16 * 60, () => fixAt(STILL));
    await settings({ stopCheckOn: true });
    expect(await asked(tripId)).toEqual([]);
  });
  it("'Off the route' and 'ended far' switched off in the zone (routeCheckOn, farCheckOn): not asked", async () => {
    await settings({ routeCheckOn: false, farCheckOn: false });
    try {
      const tripId = await onTrip();
      await sends(40, () => fixAt({ lat: DROP.lat, lng: 18.235 }));
      expect((await driver.command(tripId, "complete")).status).toBe(200);
      await sim.tick();
      expect(await asked(tripId)).toEqual([]);
    } finally {
      await settings({ routeCheckOn: true, farCheckOn: true });
    }
  });
  it("the five switches: four on and 'longer' off when nothing is saved; a saved value is kept", async () => {
    const { rideCheckSettingsOf } = await import("../../src/trips/onTripSettings.js");
    expect(rideCheckSettingsOf(undefined)).toMatchObject({ stopCheckOn: true, routeCheckOn: true, farCheckOn: true, longerCheckOn: false, crashCheckOn: true });
    expect(rideCheckSettingsOf({ rideCheck: { stopCheckOn: false, longerCheckOn: true, crashCheckOn: "no" } })).toMatchObject({ stopCheckOn: false, longerCheckOn: true, crashCheckOn: true });
    // The admin's old names were saved but never did anything: an old "off" switches nothing off.
    expect(rideCheckSettingsOf({ rideCheck: { stopOn: false, routeOn: false, farOn: false, longerOn: true, crashOn: false } })).toMatchObject({ stopCheckOn: true, routeCheckOn: true, farCheckOn: true, longerCheckOn: false, crashCheckOn: true });
  });
  it("a number outside its range is refused, not read as the default", async () => {
    const { rideCheckProblem } = await import("../../src/trips/onTripSettings.js");
    expect(rideCheckProblem({ rideCheck: { stopMinutes: 31 } })).toBe("rideCheck.stopMinutes must be a number from 1 to 30");
    expect(rideCheckProblem({ rideCheck: { endFarMeters: "5000" } })).toMatch(/endFarMeters must be a number/);
    for (const fine of [undefined, {}, { rideCheck: {} }, { rideCheck: { stopMinutes: 30, endFarMeters: 5000 } }]) expect(rideCheckProblem(fine)).toBeNull();
    await expect(settings({ stopMinutes: 31 })).rejects.toThrow(/stopMinutes must be a number from 1 to 30/);
  });
  it("holds: both fields saved and published through the admin calls come back and are served to both apps", async () => {
    await settings({ stopMinutes: 17, endFarMeters: 4000 });
    const back = await admin.get("/admin/config/driver_app_config?zoneId=Z001");
    expect(back.body["document"]["rideCheck"]).toMatchObject({ stopMinutes: 17, endFarMeters: 4000 });
    expect((await driver.get("/driver/config?zoneId=Z001")).body["rideCheck"]).toMatchObject({ stopMinutes: 17, endFarMeters: 4000 });
    expect((await rider.get("/rider/config?zoneId=Z001")).body["rideCheck"]).toMatchObject({ stopMinutes: 17, endFarMeters: 4000 });
  });
});

/** Row L-FAR-FINISH-OLD-POSITION (order M31, yes 19:52): an old position gives 1 km per minute of age, at most 5 km in all. */
describe("ended far with an old position: the room for its age is at most 5 km", () => {
  const KM_LNG = 1 / (111.32 * Math.cos((DROP.lat * Math.PI) / 180)); // degrees of longitude for 1 km here
  const east = (km: number) => ({ lat: DROP.lat, lng: DROP.lng + km * KM_LNG });
  const endAt = async (km: number, ageMinutes: number) => {
    const tripId = await onTrip();
    await settings({ endFarMeters: 5000, offRouteKm: 20 });
    await send(fixAt(east(km)));
    if (ageMinutes > 0) {
      pass(30);
      await send(fixAt(DROP, { accuracy: 900 })); // not a good position: the old one stays the last good one
      pass(ageMinutes * 60 - 30);
    }
    const res = await driver.command(tripId, "complete");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await sim.tick();
    return asked(tripId);
  };

  it("the last good position is 10 min old and 14 km away (9 km past the 5 km limit): asked (5 + 5 km of room, not 5 + 10)", async () => {
    expect(await endAt(14, 10)).toEqual(BOTH("dropped_far"));
  });
  it("holds: 3 min old and 7 km away (2 km past the limit): nobody is asked (5 + 3 km of room)", async () => {
    expect(await endAt(7, 3)).toEqual([]);
  });
  it("holds: a fresh position 6 km away is asked, 4 km away is not", async () => {
    expect(await endAt(6, 0)).toEqual(BOTH("dropped_far"));
    expect(await endAt(4, 0)).toEqual([]);
  });
});
