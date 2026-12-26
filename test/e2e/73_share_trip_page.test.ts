import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { buildWorkerConfig } from "../../src/jobs/workerConfig.js";
import { housekeepingHandlers, CLEANUP_TRIP_SHARES } from "../../src/jobs/housekeeping.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { PlacesUnavailable, type Places } from "../../src/maps/places.js";
import { decodePolyline, encodePolyline } from "../../src/maps/polyline.js";
import { haversineKm } from "../../src/maps/routing.js";
import { SHARE } from "../../src/safety/tripShare.js";
import { bookAndAccept, drive, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * The shared trip page in the look of the app's ride page (contract.json#shareTrip.ridePage; owner 2026-12-26 "Approved",
 * "No only stopped and finished", "Say this is not exact location"). A link made with showsRoute shows the route, the
 * drop-off and an early end; every other link keeps the promise it was made with (51_share_trip.test.ts).
 */
type At = { lat: number; lng: number };
const metres = (x: At, y: At) => haversineKm(x, y) * 1000;
const LIVE = ["car", "dropoff", "eta", "phase", "pickup", "position", "refreshSeconds", "route", "state", "step", "updatedAt"];
const STOPPED = ["address", "car", "dropoff", "pickup", "position", "refreshSeconds", "route", "state", "stoppedAt", "updatedAt"];
/** Sergels torg to Medborgarplatsen by way of a point on the bridge. */
const ROAD: At[] = [{ lat: 59.3326, lng: 18.0649 }, { lat: 59.3235, lng: 18.0715 }, { lat: 59.3143, lng: 18.0735 }];
/** On that road, about 1 km from both ends. */
const MIDWAY: At = { lat: 59.3237, lng: 18.0713 };

let sim: Sim;
let rider: Rider;
let a: Driver;
let owner: Admin;

beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  a = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
});
afterAll(async () => {
  await sim.stop();
});
afterEach(async () => {
  await settings({});
  const active = await rider.get("/rider/trips/active");
  const tripId = active.status === 200 ? (active.body["tripId"] as string | undefined) : undefined;
  if (tripId) {
    if (["rider_onboard", "in_trip", "approaching_dropoff"].includes((await a.trip(tripId))["status"])) await finish(tripId);
    else await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
  }
  await sim.advance(5);
  await a.moveTo(PLACES.nearSergels);
});

let addresses = 0;
const read = (path: string, headers: Record<string, string> = {}) => sim.app.inject({ method: "GET", url: path, remoteAddress: `10.7.${(++addresses >> 8) & 255}.${addresses & 255}`, headers });
const json = async (token: string) => {
  const res = await read(`/api/v1/share/${token}`);
  return { status: res.statusCode, body: res.json() as Json, text: res.body };
};
const page = async (token: string, language = "en") => read(`/s/${token}`, { "accept-language": language });
const share = async (tripId: string, body: Json = { showsRoute: true }): Promise<string> => {
  const made = await rider.post(`/rider/trips/${tripId}/share`, body);
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return /\/s\/([A-Za-z0-9_-]{22})$/.exec(made.body["url"])![1]!;
};
const settings = (extra: Json) => sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, shareTrip: { on: true, ...extra } }));

async function sharedTrip(body?: Json): Promise<{ tripId: string; token: string }> {
  const { tripId } = await bookAndAccept(sim, rider, a);
  await sim.db.updateTable("trips").set({ route_polyline: encodePolyline(ROAD) }).where("trip_id", "=", tripId).execute();
  return { tripId, token: await share(tripId, body) };
}
/** The rider is in the car and it has driven to MIDWAY. */
async function midway(tripId: string): Promise<void> {
  await drive(a, tripId, "in_trip");
  await sim.advance(60);
  await a.moveTo({ lat: 59.33, lng: 18.0668 });
  await sim.advance(30);
  await a.moveTo(MIDWAY);
}
async function finish(tripId: string): Promise<void> {
  if ((await a.trip(tripId))["status"] !== "approaching_dropoff") await drive(a, tripId, "in_trip");
  await sim.advance(60);
  await a.moveTo(PLACES.medborgar);
  const done = await a.command(tripId, "complete");
  expect(done.status, JSON.stringify(done.body)).toBe(200);
}
const ENDS: Record<string, (tripId: string) => Promise<{ status: number; body: Json }>> = {
  "the rider ends early": (tripId) => rider.command(tripId, "end-early", { reasonCode: "plans_changed" }),
  "the driver finishes far from the drop-off": (tripId) => a.command(tripId, "complete"),
  "the driver cancels on the way": (tripId) => a.command(tripId, "cancel", { reasonCode: "vehicle_issue_on_trip" }),
};
/** The spot is on the shared page's terms: 100 to 200 m from the car, and the car's own place is nowhere in the text. */
function behind(position: Json | null, car: At, text: string): void {
  expect(position).not.toBeNull();
  const m = metres(position as unknown as At, car);
  expect(m).toBeGreaterThanOrEqual(100);
  expect(m).toBeLessThanOrEqual(200);
  // The latitude alone (every road here runs north to south, so a spot behind may share the longitude).
  expect(text).not.toContain(String(car.lat));
}

describe("shared trip page: a link made with showsRoute, while the ride is live", () => {
  it("answers exactly the listed fields: step, the cut route, both pins about 100 m off; no name, no address, no exact place", async () => {
    const { tripId, token } = await sharedTrip();
    await midway(tripId);
    const { status, body, text } = await json(token);
    expect(status).toBe(200);
    expect(Object.keys(body).sort()).toEqual(LIVE);
    expect(body).toMatchObject({ state: "live", phase: "on_trip", step: "on_trip", refreshSeconds: 20 });
    expect(body["pickup"]).toEqual({ lat: 59.333, lng: 18.065 });
    expect(body["dropoff"]).toEqual({ lat: 59.314, lng: 18.074 });
    const line = decodePolyline(body["route"]);
    expect(metres(line[0]!, ROAD[0]!)).toBeCloseTo(150, -1);
    expect(metres(line.at(-1)!, ROAD.at(-1)!)).toBeCloseTo(150, -1);
    behind(body["position"], MIDWAY, text);
    const mine = await rider.trip(tripId);
    for (const word of [tripId, rider.id, a.id, PLACES.sergels.address, PLACES.medborgar.address, mine["driver"]["firstName"], mine["pickupPin"], String(PLACES.medborgar.lat), String(mine["fare"]["amountMinor"])]) {
      if (typeof word === "string" && word.length >= 3) expect(text).not.toContain(word);
    }
    // The page tells the same and no more.
    const html = (await page(token)).body;
    for (const word of [tripId, PLACES.sergels.address, PLACES.medborgar.address, mine["driver"]["firstName"], String(MIDWAY.lat), String(PLACES.medborgar.lat), token]) expect(html).not.toContain(word);
    const at = body["position"];
    expect(html).toContain(`https://maps.google.com/?q=${at.lat},${at.lng}`);
  });

  it("the spot is the same for every link of the trip and every read, so more reads tell nothing more", async () => {
    const { tripId, token } = await sharedTrip();
    const second = await share(tripId);
    const old = await share(tripId, {});
    await midway(tripId);
    const spots = [await json(token), await json(second), await json(token), await json(old)].map((r) => ({ lat: r.body["position"].lat, lng: r.body["position"].lng }));
    for (const spot of spots) expect(spot).toEqual(spots[0]);
  });

  it("before the rider is in the car no car is shown (open with the owner: today's rule), also not where it came from right after boarding", async () => {
    expect(SHARE.ridePage.open.carBeforePickup).toBe(false);
    const { tripId, token } = await sharedTrip();
    await a.moveTo(PLACES.odenplan);
    await a.moveTo(PLACES.nearSergels);
    await sim.advance(10);
    expect((await json(token)).body).toMatchObject({ step: "on_the_way", position: null, route: expect.any(String) });
    await drive(a, tripId, "arrived");
    expect((await json(token)).body).toMatchObject({ step: "at_pickup", position: null, eta: null });
    await sim.advance(10);
    await drive(a, tripId, "rider_onboard");
    expect((await json(token)).body).toMatchObject({ step: "on_trip", position: null });
    const html = (await page(token)).body;
    expect(html).not.toContain("maps.google.com");
    expect(html).not.toContain("This is not the exact location");
  });

  it("near the drop-off: step 'arriving' with the app's own 'Almost there', and the car stays visible", async () => {
    const { tripId, token } = await sharedTrip();
    await midway(tripId);
    const near = { lat: 59.3165, lng: 18.0735 };
    await a.moveTo(near);
    await sim.tick();
    const { body, text } = await json(token);
    expect(body).toMatchObject({ step: "arriving", phase: "on_trip" });
    behind(body["position"], near, text);
    expect((await page(token)).body).toMatch(/<h1[^>]*>Arriving<\/h1>/);
  });

  it("queued behind another rider's ride: no car, no time, step on the way", async () => {
    const { tripId, token } = await sharedTrip();
    await sim.db.updateTable("trips").set({ next_after_trip_id: tripId }).where("trip_id", "=", tripId).execute();
    expect((await json(token)).body).toMatchObject({ phase: "queued", step: "on_the_way", position: null, eta: null });
    await sim.db.updateTable("trips").set({ next_after_trip_id: null }).where("trip_id", "=", tripId).execute();
  });

  it("without a stored road line, or with one shorter than the two cuts, there is no line", async () => {
    const { tripId, token } = await sharedTrip();
    for (const line of [null, encodePolyline([ROAD[0]!, { lat: 59.331, lng: 18.0655 }])]) {
      await sim.db.updateTable("trips").set({ route_polyline: line }).where("trip_id", "=", tripId).execute();
      expect((await json(token)).body["route"]).toBeNull();
    }
  });
});

describe("shared trip page: links made without showsRoute keep their promise", () => {
  it("no body, {}, false and anything else make today's answer: the same fields, no route, no pins, 500 m hidden, nothing after an early end", async () => {
    await settings({ lastViewMinutes: 60, stopAddress: true });
    const { tripId, token } = await sharedTrip({ showsRoute: "yes" });
    const others = [await share(tripId, {}), await share(tripId, { showsRoute: false })];
    await midway(tripId);
    for (const t of [token, ...others]) {
      const { body, text } = await json(t);
      expect(Object.keys(body).sort()).toEqual(["car", "eta", "phase", "position", "refreshSeconds", "state", "updatedAt"]);
      behind(body["position"], MIDWAY, text);
      const html = (await page(t)).body;
      expect(html).not.toMatch(/"route"|"dropoff"|"pickup"/);
      expect(html).toContain("On trip");
    }
    await a.moveTo({ lat: 59.3175, lng: 18.0735 });
    expect((await json(token)).body["position"]).toBeNull();
    await a.moveTo(MIDWAY);
    expect((await ENDS["the rider ends early"]!(tripId)).status).toBe(200);
    for (const t of [token, ...others]) expect((await json(t)).status).toBe(410);
    const rows = await sim.db.selectFrom("trip_shares").select(["shows_route", "stopped_at", "stop_fix_at", "stop_address"]).where("trip_id", "=", tripId).execute();
    expect(rows).toEqual(Array.from({ length: 3 }, () => ({ shows_route: false, stopped_at: null, stop_fix_at: null, stop_address: null })));
  });
});

describe("shared trip page: 'The ride stopped here', only for a ride that ended early", () => {
  for (const [how, end] of Object.entries(ENDS)) {
    it(`${how}: shown for the zone's minutes, then ended`, async () => {
      await settings({ lastViewMinutes: 60 });
      const { tripId, token } = await sharedTrip();
      await midway(tripId);
      const at = sim.clock.now;
      const done = await end(tripId);
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      const { status, body, text } = await json(token);
      expect(status).toBe(200);
      expect(Object.keys(body).sort()).toEqual(STOPPED);
      expect(body).toMatchObject({ state: "stopped", stoppedAt: at.toISOString(), address: null, dropoff: { lat: 59.314, lng: 18.074 } });
      behind(body["position"], MIDWAY, text);
      const html = (await page(token)).body;
      expect(html).toContain("The ride stopped here");
      expect(html).toContain("Trip ended early");
      expect(html).toContain("Stopped");
      expect(html).toContain("This link soon stops working.");
      expect(html).not.toContain("maps.google.com");
      // The car drives on to its next ride: the page never follows it.
      await sim.advance(30);
      await a.moveTo(PLACES.odenplan);
      expect((await json(token)).body["position"]).toEqual(body["position"]);
      sim.clock.now = new Date(at.getTime() + 60 * 60_000 - 1000);
      expect((await json(token)).status).toBe(200);
      sim.clock.now = new Date(at.getTime() + 60 * 60_000);
      expect(await json(token)).toMatchObject({ status: 410, body: { state: "ended", reason: "share_ended" } });
      expect((await page(token)).body).toContain("This trip has ended. The link no longer works.");
    });
  }

  it("without the setting (today's rule) an early end closes the link at once and keeps nothing", async () => {
    const { tripId, token } = await sharedTrip();
    await midway(tripId);
    await ENDS["the rider ends early"]!(tripId);
    expect((await json(token)).status).toBe(410);
    expect(await sim.db.selectFrom("trip_shares").select(["stopped_at", "stop_fix_at"]).where("trip_id", "=", tripId).executeTakeFirst()).toEqual({ stopped_at: null, stop_fix_at: null });
  });

  it("never at a normal end, a cancel before the rider is in, a no-show or an end by Movera's staff", async () => {
    await settings({ lastViewMinutes: 60 });
    const ended = async (token: string) => expect((await json(token)).status).toBe(410);
    let trip = await sharedTrip();
    await finish(trip.tripId);
    await ended(trip.token);

    trip = await sharedTrip();
    await drive(a, trip.tripId, "arrived");
    expect((await rider.command(trip.tripId, "cancel", { reasonCode: "plans_changed" })).status).toBe(200);
    await ended(trip.token);

    trip = await sharedTrip();
    await drive(a, trip.tripId, "arrived");
    await sim.advance(5 * 60 + 5);
    expect((await a.command(trip.tripId, "no-show", { reasonCode: "rider_no_show" })).status).toBe(200);
    await ended(trip.token);

    trip = await sharedTrip();
    await midway(trip.tripId);
    const version = (await rider.trip(trip.tripId))["version"];
    const staff = await owner.tripCommand(trip.tripId, "complete", { expectedVersion: version, note: "test" });
    expect(staff.status, JSON.stringify(staff.body)).toBe(200);
    await ended(trip.token);
  });

  it("a rider who presses End at the drop-off has arrived: not a stopped ride", async () => {
    await settings({ lastViewMinutes: 60 });
    const { tripId, token } = await sharedTrip();
    await midway(tripId);
    await sim.advance(60);
    await a.moveTo(PLACES.medborgar);
    expect((await ENDS["the rider ends early"]!(tripId)).status).toBe(200);
    expect((await json(token)).status).toBe(410);
  });

  it("a car that stands still during the ride is no stop: the ride goes on", async () => {
    await settings({ lastViewMinutes: 60 });
    const { tripId, token } = await sharedTrip();
    await midway(tripId);
    for (let n = 0; n < 6; n++) {
      await sim.advance(60);
      await a.moveTo(MIDWAY);
    }
    expect((await json(token)).body).toMatchObject({ state: "live", step: "on_trip" });
  });

  it("an old last position is not shown as the stop: only that it ended early, and when", async () => {
    await settings({ lastViewMinutes: 60 });
    const { tripId, token } = await sharedTrip();
    await midway(tripId);
    await sim.db.updateTable("driver_locations").set({ received_at: new Date(sim.clock.now.getTime() - 121_000) }).where("driver_id", "=", a.id).execute();
    // Far enough that no car could have reached the drop-off in that time: still an early end.
    await sim.db.updateTable("trips").set({ dropoff: JSON.stringify({ address: "Far", lat: 59.6, lng: 18.0735 }) }).where("trip_id", "=", tripId).execute();
    await ENDS["the rider ends early"]!(tripId);
    expect((await json(token)).body).toMatchObject({ state: "stopped", position: null, address: null });
    const html = (await page(token)).body;
    expect(html).toMatch(/<h1[^>]*>Trip ended early<\/h1>/);
    expect(html).not.toContain("The ride stopped here");
  });

  it("the rider's 'Stop sharing' and the zone's switch end it at once; the list shows the link while it is shown", async () => {
    await settings({ lastViewMinutes: 60 });
    let { tripId, token } = await sharedTrip();
    const old = await share(tripId, {});
    await midway(tripId);
    await ENDS["the rider ends early"]!(tripId);
    expect((await json(old)).status).toBe(410);
    expect((await rider.get(`/rider/trips/${tripId}/share`)).body.items).toHaveLength(1);
    expect((await rider.send("DELETE", `/rider/trips/${tripId}/share`)).status).toBe(204);
    expect((await json(token)).status).toBe(410);
    expect((await rider.get(`/rider/trips/${tripId}/share`)).body.items).toEqual([]);

    await sim.advance(5);
    await a.moveTo(PLACES.nearSergels);
    ({ tripId, token } = await sharedTrip());
    await midway(tripId);
    await ENDS["the rider ends early"]!(tripId);
    expect((await json(token)).status).toBe(200);
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, shareTrip: { on: false, lastViewMinutes: 60 } }));
    expect((await json(token)).status).toBe(410);
    await settings({ lastViewMinutes: 60 });
    expect((await json(token)).status).toBe(410);
  });

  it("never longer than the link itself would have worked", async () => {
    await settings({ lastViewMinutes: 360 });
    const { tripId, token } = await sharedTrip();
    await midway(tripId);
    await sim.db.updateTable("trip_shares").set({ expires_at: new Date(sim.clock.now.getTime() + 60_000) }).where("trip_id", "=", tripId).execute();
    await ENDS["the rider ends early"]!(tripId);
    expect((await json(token)).status).toBe(200);
    sim.clock.now = new Date(sim.clock.now.getTime() + 60_000);
    expect((await json(token)).status).toBe(410);
  });
});

describe("shared trip page: the street address of the stop, behind its own setting (off)", () => {
  const asked: Json[] = [];
  const places = (answer: () => Promise<string | null>): Places => ({
    autocomplete: async () => [],
    geocode: async () => { throw new PlacesUnavailable("not used"); },
    reverse: async (input) => (asked.push(input), answer()),
  });
  const work = async (answer: () => Promise<string | null>) => {
    const errors: unknown[] = [];
    const { handlers } = buildWorkerConfig((sim.app as unknown as { router: never }).router, { timerLanes: 1, dispatchLanes: 1 }, undefined, places(answer));
    await new TimerWorker(sim.db, { handlers, logger: { warn: () => undefined, error: (data) => errors.push(data) }, clock: () => sim.clock.now }).runDue();
    expect(errors).toEqual([]);
  };
  const stopHere = async () => {
    const { tripId, token } = await sharedTrip();
    await midway(tripId);
    await ENDS["the rider ends early"]!(tripId);
    asked.length = 0;
    return { tripId, token };
  };

  it("off: nothing is looked up, nothing is kept, nothing is shown", async () => {
    expect(SHARE.ridePage.open.stopAddress).toBe(false);
    await settings({ lastViewMinutes: 60 });
    const { token } = await stopHere();
    await work(async () => "Götgatan 1, Stockholm");
    expect(asked).toEqual([]);
    expect((await json(token)).body["address"]).toBeNull();
  });

  it("on: looked up once after the end, in the zone's language; hidden again the moment it is switched off; cleared after 6 hours", async () => {
    await settings({ lastViewMinutes: 60, stopAddress: true });
    const { tripId, token } = await stopHere();
    expect((await json(token)).body["address"]).toBeNull();
    await work(async () => "Götgatan <1>, Stockholm");
    await work(async () => "Elsewhere");
    expect(asked).toEqual([{ lat: MIDWAY.lat, lng: MIDWAY.lng, language: "sv" }]);
    expect((await json(token)).body["address"]).toBe("Götgatan <1>, Stockholm");
    const html = (await page(token)).body;
    expect(html).toContain("Götgatan &lt;1&gt;, Stockholm");
    expect(html).not.toContain("Trip ended early");
    // The street is the real one, so this one view does not say that the place is not exact; every other view does.
    for (const lang of ["en", "sv", "fr"] as const) expect((await page(token, lang)).body.replaceAll("&#39;", "'"), lang).not.toContain(SHARE.texts[lang]["notExact"]);
    await settings({ lastViewMinutes: 60 });
    expect((await json(token)).body["address"]).toBeNull();
    expect((await page(token)).body).toContain("This is not the exact location");
    const kept = () => sim.db.selectFrom("trip_shares").select("stop_address").where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    const stoppedAt = sim.clock.now.getTime();
    const run = async (hours: number) => {
      const at = new Date(stoppedAt + hours * 3_600_000);
      await sim.db.insertInto("timers").values({ kind: CLEANUP_TRIP_SHARES, ref_id: "all", due_at: at }).onConflict((c) => c.columns(["kind", "ref_id"]).doUpdateSet({ due_at: at })).execute();
      await new TimerWorker(sim.db, { handlers: { [CLEANUP_TRIP_SHARES]: housekeepingHandlers[CLEANUP_TRIP_SHARES]! }, logger: { warn: () => undefined, error: (data) => { throw new Error(JSON.stringify(data)); } }, clock: () => at }).runDue();
    };
    await run(5.9);
    expect((await kept()).stop_address).not.toBeNull();
    await run(6.1);
    expect((await kept()).stop_address).toBeNull();
  });

  it("the map company answers nothing or not at all: the ride ended all the same, no address, no guess", async () => {
    await settings({ lastViewMinutes: 60, stopAddress: true });
    const first = await stopHere();
    await work(async () => null);
    expect((await json(first.token)).body).toMatchObject({ state: "stopped", address: null });
    await sim.advance(5);
    await a.moveTo(PLACES.nearSergels);
    const second = await stopHere();
    await work(async () => { throw new PlacesUnavailable("down"); });
    expect(asked).toHaveLength(1);
    expect((await json(second.token)).body).toMatchObject({ state: "stopped", address: null });
  });
});

describe("shared trip page: the two settings", () => {
  it("a wrong type or range is refused, the apps still get { on } only", async () => {
    const draft = await owner.get("/admin/config/rider_app_config?zoneId=Z001");
    for (const bad of [{ lastViewMinutes: -1 }, { lastViewMinutes: 361 }, { lastViewMinutes: 1.5 }, { lastViewMinutes: "60" }, { stopAddress: "no" }]) {
      const res = await owner.put("/admin/config/rider_app_config", { expectedVersion: draft.body["version"], zoneId: "Z001", document: { ...draft.body["document"], shareTrip: { on: true, ...bad } } });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body["reason"]).toBe("invalid_document");
    }
    await settings({ lastViewMinutes: 60, stopAddress: true });
    expect((await rider.get("/rider/config?zoneId=Z001")).body["shareTrip"]).toEqual({ on: true });
  });
});

describe("shared trip page: the page itself", () => {
  it("is complete without script, in three languages, and no script or outside address is in it but its own", async () => {
    const { tripId, token } = await sharedTrip();
    await drive(a, tripId, "arrived");
    // The step is short; the line under the title keeps its own words.
    const waiting = (await page(token, "sv")).body;
    expect(waiting).toContain("<span>Vid upphämtning</span>");
    expect(waiting).toContain('<p class="sub">Vid upphämtningen</p>');
    await midway(tripId);
    for (const lang of ["en", "sv", "fr"] as const) {
      const t = SHARE.texts[lang];
      const res = await page(token, lang);
      const html = res.body;
      const bare = html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/&#39;/g, "'");
      for (const key of ["titleOnTrip", "stepOnTheWay", "stepAtPickup", "stepOnTrip", "stepArriving", "notExact", "endsWhenOver"]) expect(bare, `${lang} ${key}`).toContain(t[key]);
      expect(html).toContain('<noscript><meta http-equiv="refresh" content="20"></noscript>');
      expect(html).not.toMatch(/og:|twitter:|<meta name="description"| onload=| onclick=|javascript:/);
      expect(html.match(/https?:\/\/[^"'\s<>]+/g)!.filter((u) => !u.startsWith("https://maps.google.com/?q=") && !u.startsWith("http://www.w3.org/"))).toEqual([]);
      const nonce = /script-src 'nonce-([A-Za-z0-9+/=_-]{16,})'/.exec(String(res.headers["content-security-policy"]))![1]!;
      const scripts = html.match(/<script[^>]*>/g)!;
      expect(scripts).toEqual([`<script nonce="${nonce}">`]);
      expect(res.headers["content-security-policy"]).toBe(`default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
    }
    expect(String((await page(token)).headers["content-security-policy"])).not.toBe(String((await page(token)).headers["content-security-policy"]));
  });

  it("an ended or unknown link has no script, no map data and nothing to reload", async () => {
    const { tripId, token } = await sharedTrip();
    await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
    for (const t of [token, "A".repeat(22)]) {
      const res = await page(t);
      expect([404, 410]).toContain(res.statusCode);
      expect(res.body).not.toMatch(/<script|data-map|http-equiv="refresh"/);
      expect(res.headers["content-security-policy"]).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    }
  });

  it("no map key: no frame, no map data, and GET /share-map is 404 without a word to the map company", async () => {
    const { tripId, token } = await sharedTrip();
    await midway(tripId);
    expect((await page(token)).body.replace(/<(script|style)[\s\S]*?<\/\1>/g, "")).not.toMatch(/iframe|share-map|data-map/);
    const res = await read("/share-map");
    expect(res.statusCode).toBe(404);
    expect(res.headers["x-robots-tag"]).toBe("noindex, nofollow");
  });

  it("with a map key: the page has a walled-off frame and hands it only the shown places; the frame holds no trip data and no link", async () => {
    const { tripId, token } = await sharedTrip();
    await midway(tripId);
    const key = `browser-key-${"x".repeat(12)}`;
    const app = await buildApp({ env: { ...sim.env, SHARE_MAP_KEY: key }, logger: false, db: sim.db, clock: () => sim.clock.now });
    try {
      const res = await app.inject({ method: "GET", url: `/s/${token}`, headers: { "accept-language": "en" } });
      expect(String(res.headers["content-security-policy"])).toContain("; frame-src 'self';");
      expect(res.body).not.toContain(key);
      const map = JSON.parse(/data-map="([^"]*)"/.exec(res.body)![1]!.replaceAll("&quot;", '"')) as Json;
      expect(Object.keys(map).sort()).toEqual(["dropoff", "pickup", "position", "route", "stopped"]);
      expect(JSON.stringify(map)).not.toContain(String(MIDWAY.lat));
      const frame = await app.inject({ method: "GET", url: "/share-map" });
      expect(frame.statusCode).toBe(200);
      expect(frame.body).toContain(key);
      // A key the map company refuses leaves the plain light area, never its error box.
      expect(frame.body).toContain("window.gm_authFailure=function");
      for (const word of [token, tripId, "59.", "18.0"]) expect(frame.body).not.toContain(word);
      expect(frame.headers["referrer-policy"]).toBe("strict-origin");
      expect(frame.headers["cache-control"]).toBe("no-store");
      expect(frame.headers["x-robots-tag"]).toBe("noindex, nofollow");
      const csp = String(frame.headers["content-security-policy"]);
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("frame-ancestors 'self'");
      expect(csp).not.toMatch(/script-src[^;]*'unsafe-(inline|eval)'/);
    } finally {
      await app.close();
    }
  });
});
