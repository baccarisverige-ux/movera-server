import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { buildApp } from "../../src/app.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { buildWorkerConfig } from "../../src/jobs/workerConfig.js";
import { encodePolyline } from "../../src/maps/polyline.js";
import { EstimateRouter } from "../../src/maps/routing.js";
import { bookAndAccept, drive, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Ride Check times and false alarms: PROOF ONLY (owner order 2026-12-22). No code is changed on this branch.
 * A test whose name starts with "RED" shows a wrong behaviour of today's server and must fail until it is built.
 * A test whose name starts with "holds" shows a rule that already works and must stay so with 15 minutes / 5 km.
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
  it("RED: the car stands still 16 min, the repeated fix has no resentAt (an app build without the mark)", async () => {
    const tripId = await onTrip();
    await repeated(16 * 60, false);
    expect(await asked(tripId)).toEqual(BOTH("long_stop"));
  });

  it("holds: the car stands still 16 min, the repeated fix carries resentAt (today's builds, country 20 min)", async () => {
    const tripId = await onTrip();
    await repeated(16 * 60, true);
    expect(await asked(tripId)).toEqual(BOTH("long_stop"));
  });

  it("RED: a zone with 30 min (allowed by the range): the car stands still 32 min, repeated fix with resentAt", async () => {
    await settings({ stopMinutes: 30 });
    const tripId = await onTrip({ boardedMinutes: 31 });
    await repeated(32 * 60, true);
    expect(await asked(tripId)).toEqual(BOTH("long_stop"));
  });

  it("RED: the country keeps an old position only 10 min (allowed: 5 to 60): the car stands still 16 min, resentAt", async () => {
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

describe("long stop: false alarms", () => {
  it("RED: tunnel, web app: the GPS froze while the car drove, the browser app stamps the same place with a new time", async () => {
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

  it("RED: waiting 150 m from a middle stop (nobody tapped 'arrived', too far for the automatic arrival)", async () => {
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
  it("RED: the car is exactly on the road route kept with the trip (Google's line), but the check uses a straight line", async () => {
    const tripId = await onTrip();
    await sim.db.updateTable("trips").set({ route_polyline: encodePolyline(ROAD) }).where("trip_id", "=", tripId).execute();
    await sends(60, () => fixAt(ROAD[1]!));
    expect(await asked(tripId)).toEqual([]);
  });

  it("RED: one single wrong GPS position 4 km away, the next ones are right", async () => {
    const tripId = await onTrip();
    await send(fixAt({ lat: STILL.lat, lng: 18.14 }, { accuracy: 40 }));
    pass(35);
    await send(fixAt(STILL));
    expect(await asked(tripId)).toEqual([]);
  });

  it("RED: a new destination during the ride: the car has not moved, and is at once 'off' the line pickup to new drop-off", async () => {
    const east = { address: "Nacka", lat: 59.3326, lng: 18.2 };
    const tripId = await onTrip({ dropoff: east });
    // Half way to the east, on the route.
    const here = { lat: 59.3326, lng: 18.13 };
    await sends(60, () => fixAt(here));
    expect(await asked(tripId)).toEqual([]);
    // The rider's new destination is accepted (routeChange.ts sets the new drop-off and clears the kept route).
    await sim.db.updateTable("trips").set({ dropoff: JSON.stringify({ address: "South", lat: 59.27, lng: 18.0649 }), planned_route: null, route_polyline: null }).where("trip_id", "=", tripId).execute();
    pass(35);
    await sends(30, () => fixAt(here));
    expect(await asked(tripId)).toEqual([]);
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

  it("RED: no GPS for the last 9 min (tunnel, app closed): the last position is old, the driver ends at the drop-off", async () => {
    const tripId = await nearRoute(await onTrip());
    await send(fixAt(FAR));
    pass(9 * 60);
    await complete(tripId);
    expect(await asked(tripId)).toEqual([]);
  });

  it("RED: the last position has very bad accuracy (3 km)", async () => {
    const tripId = await nearRoute(await onTrip());
    await send(fixAt({ lat: DROP.lat, lng: 18.17 }, { accuracy: 3000 }));
    await complete(tripId);
    expect(await asked(tripId)).toEqual([]);
  });
});

describe("the card after the ride moved on, and two checks at once", () => {
  it("RED: the car drives on after the question: no case for the safety team when nobody answers", async () => {
    const tripId = await onTrip();
    await sends(16 * 60, () => fixAt(STILL));
    // Asked within the last scans; the car now drives on for 3 minutes.
    expect(await asked(tripId)).toEqual(BOTH("long_stop"));
    for (let i = 0; i < 18; i++) {
      pass(10);
      await send(fixAt(i % 2 ? MOVING : { lat: MOVING.lat + 0.001, lng: MOVING.lng }));
    }
    expect(await cases(tripId)).toBe(0);
  });

  it("RED: the ride ends at the drop-off while the long-stop question is open: no case afterwards", async () => {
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
    expect(await cases(tripId)).toBe(0);
  });

  it("RED: the driver already answered OK to the app's own long-stop card: the server does not ask the driver again", async () => {
    const tripId = await onTrip();
    await sends(14 * 60, () => fixAt(STILL));
    const own = await driver.post(`/driver/trips/${tripId}/ride-check`, { checkId: "app-1", trigger: "long_stop", at: iso(), answer: "ok" });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    await sends(2 * 60, () => fixAt(STILL));
    expect(await asked(tripId)).toEqual(["rider:long_stop"]);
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

  it("RED: the server is down when both press OK and comes back after the answer time: no case", async () => {
    const tripId = await onTrip();
    const checkId = await askedNow(tripId);
    pass(30);
    await restart(150, async () => {
      // Nobody can reach the server: the answer does not arrive.
      await expect(ok(rider, "rider", tripId, checkId)).rejects.toThrow();
    });
    // The worker runs the timers that came due at once; the apps' answers arrive just after.
    await sim.tick();
    expect((await ok(rider, "rider", tripId, checkId)).status).toBe(200);
    expect((await ok(driver, "driver", tripId, checkId)).status).toBe(200);
    expect(await cases(tripId)).toBe(0);
  });
});

describe("saved settings", () => {
  it("RED: a zone with no saved numbers uses 15 min and 5000 m", async () => {
    const { rideCheckSettingsOf } = await import("../../src/trips/onTripSettings.js");
    expect(rideCheckSettingsOf(undefined)).toMatchObject({ stopMinutes: 15, endFarMeters: 5000 });
  });
  it("RED: 20 km is allowed for 'ended far' (today above 5000 m silently becomes the default)", async () => {
    const { rideCheckSettingsOf } = await import("../../src/trips/onTripSettings.js");
    expect(rideCheckSettingsOf({ rideCheck: { endFarMeters: 20000 } }).endFarMeters).toBe(20000);
  });
  it("RED: the admin row 'Unexpected long stop' is switched off in the zone (stopOn), the server asks anyway", async () => {
    await settings({ stopOn: false });
    const tripId = await onTrip();
    await sends(16 * 60, () => fixAt(STILL));
    await settings({ stopOn: true });
    expect(await asked(tripId)).toEqual([]);
  });
  it("holds: both fields saved and published through the admin calls come back and are served to both apps", async () => {
    await settings({ stopMinutes: 17, endFarMeters: 4000 });
    const back = await admin.get("/admin/config/driver_app_config?zoneId=Z001");
    expect(back.body["document"]["rideCheck"]).toMatchObject({ stopMinutes: 17, endFarMeters: 4000 });
    expect((await driver.get("/driver/config?zoneId=Z001")).body["rideCheck"]).toMatchObject({ stopMinutes: 17, endFarMeters: 4000 });
    expect((await rider.get("/rider/config?zoneId=Z001")).body["rideCheck"]).toMatchObject({ stopMinutes: 17, endFarMeters: 4000 });
  });
});
