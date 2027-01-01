import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { purgeOldMessages } from "../../src/trips/messages.js";
import { newKey, bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * A ride changes driver before pickup (driver A off, driver B on), contract.json#chat.appStorage.driverFrom.
 * B gets only what was said to him; nothing of the talk between the rider and A.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let a: Driver;
let b: Driver;
let owner: Admin;
let tripId = "";
const SECRET = "Door code 4417, I am alone, back entrance";
const FROM_A = "ok, call me on 070-000 11 22";
const RIDER_IP = "candidate:1 1 udp 2122260223 203.0.113.77 50001 typ srflx";
const A_IP = "candidate:1 1 udp 2122260223 198.51.100.44 50002 typ srflx";

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  owner = await sim.owner();
  rider = await sim.rider(0);
  a = await sim.driver(1, PLACES.nearSergels);
  ({ tripId } = await bookAndAccept(sim, rider, a));
  await drive(a, tripId, "driver_to_pickup");
  expect((await rider.post(`/trips/${tripId}/messages`, { text: SECRET })).status).toBeLessThan(300);
  expect((await a.post(`/trips/${tripId}/messages`, { text: FROM_A })).status).toBeLessThan(300);
  const call = await rider.post(`/trips/${tripId}/call`, {});
  expect(call.status, JSON.stringify(call.body)).toBe(200);
  const callId = call.body["callId"] as string;
  expect((await rider.post(`/calls/${callId}/signal`, { type: "ice", candidate: { candidate: RIDER_IP } })).status).toBeLessThan(300);
  expect((await a.post(`/calls/${callId}/answer`, {})).status).toBe(200);
  expect((await a.post(`/calls/${callId}/signal`, { type: "ice", candidate: { candidate: A_IP } })).status).toBeLessThan(300);
  await a.post(`/calls/${callId}/end`, { reason: "hangup" });
  // The support moves the ride to another driver.
  b = await sim.driver(2, PLACES.nearSergels);
  const version = (await owner.trip(tripId))["version"];
  const moved = await owner.tripCommand(tripId, "reassign", { expectedVersion: version, reasonCode: "admin_operational", note: "x" });
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  let offer: Json | undefined;
  for (let i = 0; i < 6 && !offer; i++) {
    await sim.tick();
    offer = await b.offerFor(tripId);
    if (!offer) await sim.advance(10);
  }
  expect((await b.accept(offer!)).status).toBe(200);
}, 60_000);
afterAll(async () => {
  await sim?.stop();
  await osrm?.close();
});

describe("a ride that got another driver", () => {
  it("control: driver A himself is out: he can no longer read the ride, its chat or its events", async () => {
    expect((await a.get(`/trips/${tripId}/messages`)).status).toBe(404);
    expect((await a.get(`/trips/${tripId}/events?after=0`)).status).toBe(404);
  });
  it("driver B does not get the chat of the rider with driver A", async () => {
    const res = await b.get(`/trips/${tripId}/messages`);
    expect(res.status).toBe(200);
    expect((res.body["items"] as Json[]).map((m) => m["text"])).toEqual([]);
  });
  it("driver B's event list does not carry that chat", async () => {
    const res = await b.get(`/trips/${tripId}/events?after=0&limit=200`);
    expect((res.body["items"] as Json[]).filter((e) => e["message"]).map((e) => e["message"].text)).toEqual([]);
  });
  it("driver B's live stream does not replay that chat", async () => {
    const stream = await sim.stream(`/trips/${tripId}/events?after=0`, b.token);
    await new Promise((r) => setTimeout(r, 400));
    const texts = stream.events.filter((e) => e.data["message"]).map((e) => e.data["message"].text);
    stream.close();
    expect(texts).toEqual([]);
  });
  it("driver B does not get the call set-up data (network addresses) of the rider and of driver A", async () => {
    const res = await b.get(`/trips/${tripId}/events?after=0&limit=200`);
    const text = JSON.stringify(res.body);
    expect([text.includes("203.0.113.77"), text.includes("198.51.100.44")]).toEqual([false, false]);
  });
  it("driver B does not get driver A's name and car", async () => {
    const res = await b.get(`/trips/${tripId}/events?after=0&limit=200`);
    const others = new Set((res.body["items"] as Json[]).map((e) => e["projection"]?.driver?.driverId).filter((d) => d && d !== b.id));
    expect([...others]).toEqual([]);
  });
});

describe("after the ride", () => {
  it("rider and driver do not keep reading each other's network address from the call", async () => {
    await drive(b, tripId, "in_trip");
    await sim.advance(60);
    await b.moveTo(PLACES.medborgar);
    expect((await b.command(tripId, "complete", {}, newKey())).status).toBe(200);
    // control: the chat text is hidden for both now
    const r = await rider.get(`/trips/${tripId}/events?after=0&limit=200`);
    const d = await b.get(`/trips/${tripId}/events?after=0&limit=200`);
    expect([JSON.stringify(r.body).includes(SECRET), JSON.stringify(d.body).includes(SECRET)]).toEqual([false, false]);
    expect({ riderReadsDriverIp: JSON.stringify(r.body).includes("198.51.100.44"), driverReadsRiderIp: JSON.stringify(d.body).includes("203.0.113.77") }).toEqual({ riderReadsDriverIp: false, driverReadsRiderIp: false });
  });
  it("the call set-up data is gone from the database after the chat's 90 days", async () => {
    await sim.db.transaction().execute((trx) => purgeOldMessages(trx, new Date(sim.clock.now.getTime() + 400 * 86_400_000)));
    const rows = await sim.db.selectFrom("trip_events").select(["kind", "message", "call"]).where("trip_id", "=", tripId).where("kind", "in", ["message", "call_signal"]).execute();
    expect(rows.filter((x) => x.message !== null)).toEqual([]); // control: the chat goes
    expect(rows.filter((x) => x.call !== null).length).toBe(0);
  });
});
