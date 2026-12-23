import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { airportSeed } from "../../src/airports/service.js";
import { bookAndAccept, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * Job 23: a destination change names terminals like a booking does (contract.json#airportPickup): an unknown terminal is
 * refused, the server writes the label the driver sees, and a label made up by the app never reaches him. The airport fee
 * on such a change is an open owner question and is not touched here.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;

const ARN = airportSeed().airports.find((a) => a.airportId === "ARN")!;
const T5 = ARN.points.find((p) => p.pointId === "arn_t5")!;
const LABEL = { airportPointId: "arn_t5", airportLabel: "ARN · Terminal 5" };
const atT5 = { address: "Arlanda", lat: T5.lat, lng: T5.lng };
const toT5 = { ...atT5, airportPointId: "arn_t5" };
const odenplan = { ...PLACES.odenplan, address: "Odenplan" };

const setArn = async (enabled: boolean) => {
  const { airportId: _a, code: _c, version, updatedAt: _u, ...doc } = (await owner.get("/admin/airports/ARN")).body;
  void _a; void _c; void _u;
  const res = await owner.put("/admin/airports/ARN", { ...doc, enabled, expectedVersion: version });
  if (res.status !== 200) throw new Error(`save ARN ${res.status} ${JSON.stringify(res.body)}`);
};

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
}, 90_000);
beforeEach(() => setArn(true));
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

type Change = { status: number; reason?: string; quote: Json; asked: Json; after: Json };
/** Books, the driver accepts, the rider changes the route, the driver says yes; the ride is ended. */
async function change(body: Json, booked: Json = {}, before: () => Promise<void> = async () => {}): Promise<Change> {
  const { tripId, accepted } = await bookAndAccept(sim, rider, driver, booked);
  try {
    await before();
    const quote = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: accepted["version"], stops: [], ...body });
    if (quote.status !== 201) return { status: quote.status, reason: quote.body["reason"] as string, quote: quote.body, asked: {}, after: await driver.trip(tripId) };
    const version = (await rider.trip(tripId))["version"];
    const patched = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: version, routeQuoteId: quote.body["routeQuoteId"] });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    const asked = await driver.trip(tripId);
    const yes = await driver.post(`/trips/${tripId}/route-change/accept`, { expectedVersion: asked["version"], changeId: asked["routeChange"].changeId });
    expect(yes.status, JSON.stringify(yes.body)).toBe(200);
    return { status: 201, quote: quote.body, asked: asked["routeChange"], after: await driver.trip(tripId) };
  } finally {
    await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
    await sim.advance(5);
    await driver.moveTo(PLACES.nearSergels);
  }
}

describe("job 23: the destination is changed during the ride", () => {
  it("to a terminal: the rider's price, the driver's question and the trip carry the server's label", async () => {
    const out = await change({ dropoff: { ...toT5, airportLabel: "made up" } });
    expect(out.status).toBe(201);
    expect(out.quote["dropoff"]).toMatchObject(LABEL);
    expect(out.asked["dropoff"]).toMatchObject(LABEL);
    expect(out.after["dropoff"]).toMatchObject(LABEL);
  });

  it.each([
    ["an unknown terminal", { ...odenplan, airportPointId: "arn_t9" }],
    ["a pin more than 30 m from the terminal", { ...odenplan, airportPointId: "arn_t5" }],
  ])("%s is refused as on a booking; the trip stays as it was", async (_name, dropoff) => {
    const out = await change({ dropoff });
    expect([out.status, out.reason]).toEqual([400, "airport_point_invalid"]);
    expect(out.after["routeChange"]).toBeUndefined();
  });

  it("a terminal of an airport that is switched off is refused", async () => {
    const out = await change({ dropoff: toT5 }, {}, () => setArn(false));
    expect(out.reason).toBe("airport_point_invalid");
  });

  it("a label made up by the app never reaches the driver, not on the destination and not on a stop", async () => {
    const out = await change({ dropoff: { ...odenplan, airportLabel: "ARN · Terminal 5" }, stops: [{ ...PLACES.medborgar, airportLabel: "CDG · Terminal 1" }] });
    expect(out.status).toBe(201);
    expect(JSON.stringify([out.quote, out.asked, out.after])).not.toContain("airportLabel");
  });

  it("away from the airport: the terminal's label is gone", async () => {
    const out = await change({ dropoff: odenplan }, { dropoff: toT5 });
    expect(out.status).toBe(201);
    expect(out.after["dropoff"]).not.toHaveProperty("airportLabel");
  });

  it("only a stop is added and the app sends the same destination without its terminal: the label stays", async () => {
    const out = await change({ dropoff: atT5, stops: [odenplan] }, { dropoff: toT5 });
    expect(out.status).toBe(201);
    expect(out.asked["dropoff"]).toMatchObject(LABEL);
    expect(out.after["dropoff"]).toMatchObject(LABEL);
  });

  it("the booked terminal stays valid for its own trip when the airport is switched off later", async () => {
    const out = await change({ dropoff: toT5, stops: [odenplan] }, { dropoff: toT5 }, () => setArn(false));
    expect(out.status, JSON.stringify(out.quote)).toBe(201);
    expect(out.after["dropoff"]).toMatchObject(LABEL);
  });
});

describe("job 23: the pickup is changed while a driver is searched", () => {
  it("an unknown terminal is refused, a made-up label is dropped", async () => {
    await driver.post("/driver/offline", {});
    const { tripId, trip } = await rider.book({});
    const ask = (pickup: Json) => rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: trip["version"], stops: [], pickup });
    expect((await ask({ ...odenplan, airportPointId: "arn_t9" })).body["reason"]).toBe("airport_point_invalid");
    const made = await ask({ ...odenplan, airportLabel: "ARN · Terminal 5" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body["pickup"]).not.toHaveProperty("airportLabel");
    await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
  });
});

describe("the pickup is moved a little (L-MOVED-PICKUP-TERMINAL)", () => {
  const near = { address: "Beside the terminal", lat: T5.lat + 0.0005, lng: T5.lng };
  let tripId = "";
  beforeEach(async () => {
    await driver.post("/driver/offline", {});
    tripId = (await rider.book({ pickup: toT5 })).tripId;
  });
  afterEach(async () => {
    await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
  });
  const move = async (pickup: Json) => rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.trip(tripId))["version"], pickup });
  const now = async () => (await rider.trip(tripId))["pickup"] as Json;

  it("a label made up by the app is dropped: only the server names a terminal", async () => {
    const res = await move({ ...near, airportLabel: "ARN · Terminal 9" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await now()).toEqual(near);
  });

  it("onto a terminal: the server's label", async () => {
    expect((await move(near)).status).toBe(200);
    const res = await move({ ...toT5, airportLabel: "made up" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await now()).toMatchObject(LABEL);
  });

  it("a terminal that is not there, or is more than 30 m away, is refused; the pickup stays", async () => {
    for (const airportPointId of ["arn_t9", "arn_t5"]) {
      const res = await move({ ...near, airportPointId });
      expect([res.status, res.body["reason"]]).toEqual([400, "airport_point_invalid"]);
    }
    expect(await now()).toMatchObject({ ...atT5, ...LABEL });
  });

  it("sent again exactly where it is, without its terminal: the label stays, also when the airport is switched off", async () => {
    expect((await move(atT5)).status).toBe(200);
    expect(await now()).toMatchObject(LABEL);
    await setArn(false);
    expect((await move(atT5)).status).toBe(200);
    expect(await now()).toMatchObject(LABEL);
  });
});
