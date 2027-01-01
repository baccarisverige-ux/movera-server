import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { takeBackNotHeading } from "../../src/trips/ride/cancel.js";
import { bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * contract.json#chat.appStorage.driverFrom: a driver reads the messages and events of a trip from his own accept on, in
 * the chat, the event list and the stream alike, however the ride came to him. The rider and staff read as before.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let a: Driver;
let b: Driver;
let owner: Admin;
beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-11-05T05:00:00Z") });
  owner = await sim.owner();
  rider = await sim.rider(0);
  a = await sim.driver(1, null);
  b = await sim.driver(2, null);
}, 60_000);
afterAll(async () => {
  await sim?.stop();
  await osrm?.close();
});

const offline = async (d: Driver) => void (await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", d.id).execute());
const say = async (who: Rider | Driver, tripId: string, text: string) => {
  const res = await who.post(`/trips/${tripId}/messages`, { text });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
};
const chat = async (who: Rider | Driver | Admin, tripId: string) => ((await who.get(`/trips/${tripId}/messages`)).body["items"] as Json[]).map((m) => m["text"]);
const events = async (who: Rider | Driver | Admin, tripId: string, after = 0) => (await who.get(`/trips/${tripId}/events?after=${after}&limit=500`)).body["items"] as Json[];
const settle = () => new Promise((r) => setTimeout(r, 300));
/** The next driver takes the ride from his own offer, as in the app. */
async function take(d: Driver, tripId: string) {
  await d.goOnline(PLACES.nearSergels);
  for (let i = 0; i < 12; i++) {
    await sim.tick();
    const offer = await d.offerFor(tripId);
    if (offer) return expect((await d.accept(offer)).status).toBe(200);
    await sim.advance(5);
  }
  throw new Error("no offer");
}
const reassign = async (tripId: string) => {
  const res = await owner.tripCommand(tripId, "reassign", { expectedVersion: (await owner.trip(tripId))["version"], reasonCode: "admin_operational", note: "x" });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};
/** A live ride that driver A took and drove towards, with one message from each side. */
async function rideWithA(): Promise<string> {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_admin"]).execute();
  await sim.db.updateTable("offers").set({ status: "withdrawn" }).where("status", "=", "open").execute();
  await offline(b);
  await offline(a);
  await sim.advance(5);
  await a.goOnline(PLACES.nearSergels);
  const { tripId } = await bookAndAccept(sim, rider, a);
  await drive(a, tripId, "driver_to_pickup");
  await sim.advance(65);
  await say(rider, tripId, "to A: back entrance");
  await say(a, tripId, "from A: on my way");
  return tripId;
}
/** Nothing of A's time on the ride reaches B, at any of the three doors. */
async function expectNothingOfA(tripId: string) {
  expect(await chat(b, tripId)).toEqual([]);
  const list = await events(b, tripId);
  const stream = await sim.stream(`/trips/${tripId}/events?after=0`, b.token);
  await settle();
  const streamed = stream.events.map((e) => e.data);
  stream.close();
  const accept = (await events(owner, tripId)).filter((e) => e["projection"]?.driver?.driverId === b.id)[0]!["sequence"] as number;
  for (const got of [list, streamed]) {
    expect(got.length).toBeGreaterThan(0);
    expect(got[0]!["sequence"]).toBe(accept);
    expect(got[0]!["projection"].driver.driverId).toBe(b.id);
    expect(got.filter((e) => e["message"])).toEqual([]);
    expect(JSON.stringify(got)).not.toContain(a.id);
  }
}

describe("the new driver reads nothing from before his accept", () => {
  it("N1 driver A cancels himself; N5 the chat is closed while no driver is on; N7, N8 the new chat and the rider's whole chat", async () => {
    const tripId = await rideWithA();
    expect((await a.command(tripId, "cancel", { reasonCode: "vehicle_issue_before_start" })).status).toBe(200);
    const between = await rider.post(`/trips/${tripId}/messages`, { text: "is anyone there" });
    expect([between.status, between.body["reason"]]).toEqual([409, "chat_closed"]);
    await offline(a);
    await take(b, tripId);
    await expectNothingOfA(tripId);
    await say(rider, tripId, "to B");
    await say(b, tripId, "from B");
    expect(await chat(b, tripId)).toEqual(["to B", "from B"]);
    expect(await chat(rider, tripId)).toEqual(["to A: back entrance", "from A: on my way", "to B", "from B"]);
    expect((await events(rider, tripId)).filter((e) => e["message"]).length).toBe(4);
    // N11: staff read all of it, as before.
    expect(await chat(owner, tripId)).toEqual(["to A: back entrance", "from A: on my way", "to B", "from B"]);
    expect((await events(owner, tripId))[0]!["sequence"]).toBe(1);
  });

  it("N2 the ride is taken back from A because he does not drive to the rider", async () => {
    const tripId = await rideWithA();
    await sim.db.transaction().execute(async (trx) => takeBackNotHeading(trx, await trx.selectFrom("trips").selectAll().where("trip_id", "=", tripId).forUpdate().executeTakeFirstOrThrow(), sim.clock.now));
    await offline(a);
    await take(b, tripId);
    await expectNothingOfA(tripId);
  });

  it("N12 no place of driver A in B's event list", async () => {
    const tripId = await rideWithA();
    const placesOfA = (await events(owner, tripId)).filter((e) => e["location"]).length;
    expect(placesOfA).toBeGreaterThan(0);
    await offline(a);
    await reassign(tripId);
    await take(b, tripId);
    const accept = (await events(b, tripId))[0]!["sequence"] as number;
    expect((await events(owner, tripId)).filter((e) => e["location"] && e["sequence"] < accept).length).toBe(placesOfA);
    expect((await events(b, tripId)).filter((e) => e["location"] && e["sequence"] < accept)).toEqual([]);
    await expectNothingOfA(tripId);
  });

  it("N4 driver A takes the same ride a second time: he reads from his second accept on", async () => {
    const tripId = await rideWithA();
    await offline(a);
    await reassign(tripId);
    await take(b, tripId);
    await say(rider, tripId, "to B only");
    await offline(b);
    await reassign(tripId);
    await take(a, tripId);
    expect(await chat(a, tripId)).toEqual([]);
    const mine = await events(a, tripId);
    expect(mine.filter((e) => e["message"])).toEqual([]);
    expect(JSON.stringify(mine)).not.toContain(b.id);
    await say(rider, tripId, "to A again");
    expect(await chat(a, tripId)).toEqual(["to A again"]);
  });

  it("the translation of a message is a read too: one from before his second accept is not found", async () => {
    const tripId = await rideWithA();
    const old = await sim.db.selectFrom("trip_messages").select("message_id").where("trip_id", "=", tripId).orderBy("sequence").executeTakeFirstOrThrow();
    // An automatic message in the reader's own language is answered as it is, without a translator.
    await sim.db.updateTable("trip_messages").set({ lang: "en", auto: "on_my_way" }).where("message_id", "=", old.message_id).execute();
    await sim.db.updateTable("drivers").set({ app_language: "en" }).where("driver_id", "=", a.id).execute();
    const ask = async () => {
      const res = await a.post(`/trips/${tripId}/messages/translate`, { messageId: old.message_id, to: "en" });
      return [res.status, res.body["text"] ?? res.body["reason"]];
    };
    expect(await ask()).toEqual([200, "to A: back entrance"]);
    await reassign(tripId);
    await take(a, tripId);
    expect(await ask()).toEqual([404, "message_not_found"]);
  });

  it("N6 the stream starts at his accept for after=0 and for a lower Last-Event-ID, and exactly after a higher one", async () => {
    const tripId = await rideWithA();
    await offline(a);
    await reassign(tripId);
    await take(b, tripId);
    await say(rider, tripId, "one");
    await say(rider, tripId, "two");
    const all = (await events(b, tripId)).map((e) => e["sequence"] as number);
    const ids = async (path: string, last?: string) => {
      const s = await sim.stream(path, b.token, last);
      await settle();
      s.close();
      return s.events.map((e) => Number(e.id));
    };
    expect(await ids(`/trips/${tripId}/events?after=0`)).toEqual(all);
    expect(await ids(`/trips/${tripId}/events`, "2")).toEqual(all);
    expect(await ids(`/trips/${tripId}/events`, String(all[0]))).toEqual(all.slice(1));
    expect((await events(b, tripId, 2)).map((e) => e["sequence"])).toEqual(all);
    // A message page cursor of his own goes on from there; the first page never starts lower.
    const page = (await b.get(`/trips/${tripId}/messages?limit=1`)).body;
    expect(page["items"].map((m: Json) => m["text"])).toEqual(["one"]);
    expect((await b.get(`/trips/${tripId}/messages?limit=1&cursor=${page["nextCursor"]}`)).body["items"].map((m: Json) => m["text"])).toEqual(["two"]);
    expect((await b.get(`/trips/${tripId}/messages?cursor=${Buffer.from("1").toString("base64url")}`)).body["items"].length).toBe(2);
  });

  it("an open stream of B goes on live after his accept", async () => {
    const tripId = await rideWithA();
    await offline(a);
    await reassign(tripId);
    await take(b, tripId);
    const s = await sim.stream(`/trips/${tripId}/events?after=0`, b.token);
    await settle();
    await say(rider, tripId, "live to B");
    expect((await s.waitFor((e) => e.data["message"] !== undefined)).data["message"].text).toBe("live to B");
    await drive(b, tripId, "arrived");
    await s.reach("arrived");
    s.close();
  });

  it("N3 a booked ride: A holds it and chats, gives it back, B takes it from the list", async () => {
    await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_admin"]).execute();
    for (const d of [a, b]) await d.goOnline(PLACES.nearSergels);
    const at = new Date(sim.clock.now.getTime() + 180 * 60_000).toISOString();
    const quote = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at })).body["quotes"][0];
    const made = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "cash" });
    const tripId = made.body["tripId"] as string;
    expect((await a.post(`/driver/reservations/${tripId}/accept`, {})).status).toBe(200);
    await say(rider, tripId, "to A: back entrance");
    await say(a, tripId, "from A: ok");
    const back = await a.post(`/driver/reservations/${tripId}/release`, { reasonCode: "scheduled_other" });
    expect(back.status, JSON.stringify(back.body)).toBeLessThan(300);
    expect((await b.post(`/driver/reservations/${tripId}/accept`, {})).status).toBe(200);
    await expectNothingOfA(tripId);
    await say(rider, tripId, "to B");
    expect(await chat(b, tripId)).toEqual(["to B"]);
  });
});
