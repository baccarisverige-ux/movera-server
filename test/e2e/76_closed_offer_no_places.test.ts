import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { schemaProblem } from "../../src/contract/schemas.js";
import { drive, fakeOsrm, newKey, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * contract.json#driverOffers.closedOffer: a driver gets the places and the measures of a ride while his offer is open and
 * while the ride is his. At every other moment, and at every door (one offer, the list, the feed as JSON and as a stream,
 * the answers of accept and decline), the offer comes without them. Staff read offers whole.
 */
const PLACES_AND_MEASURES = ["pickup", "dropoff", "stops", "routePolyline", "pickupEtaSeconds", "pickupMeters", "tripSeconds", "tripMeters"];
const ALWAYS_SENT = PLACES_AND_MEASURES.filter((k) => k !== "routePolyline");
const LINE = "_p~iF~ps|U_ulLnnqC";
const DAY = 86_400_000;

let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let other: Rider;
let a: Driver;
let b: Driver;
let owner: Admin;
beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-11-05T05:00:00Z") });
  owner = await sim.owner();
  rider = await sim.rider(0);
  other = await sim.rider(1);
  a = await sim.driver(1, PLACES.nearSergels);
  b = await sim.driver(2, null);
}, 60_000);
afterAll(async () => {
  await sim?.stop();
  await osrm?.close();
});
/** Every test starts with both drivers free, A online at the pickup and B offline. */
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_admin"]).execute();
  await sim.db.updateTable("offers").set({ status: "withdrawn" }).where("status", "=", "open").execute();
  await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "in", [a.id, b.id]).execute();
  await sim.advance(5);
  await a.goOnline(PLACES.nearSergels);
});

const offline = async (d: Driver) => {
  const version = (await d.get("/driver/profile")).body["version"];
  expect((await d.post("/driver/availability", { expectedVersion: version, onlineStatus: "offline" })).status).toBe(200);
  await sim.tick();
};
const one = async (d: Driver, offerId: string) => (await d.get(`/driver/offers/${offerId}`)).body as Json;
const list = async (d: Driver, status: string) => ((await d.get(`/driver/offers?status=${status}&limit=200`)).body["items"] ?? []) as Json[];
const feed = async (d: Driver, offerId: string, after = 0) => ((await d.get(`/driver/offers/stream?after=${after}`)).body["items"] as Json[]).filter((e) => e["offer"].offerId === offerId);
const places = (offer: Json) => PLACES_AND_MEASURES.filter((k) => k in offer);
const valid = (offer: Json) => expect(schemaProblem("Offer", offer), JSON.stringify(offer)).toBeNull();

/** The offer he can no longer take, at every door he has, now and 40 days later. */
async function expectCut(d: Driver, offerId: string, status: string) {
  const check = async () => {
    const read = await one(d, offerId);
    const inList = (await list(d, status)).find((o) => o["offerId"] === offerId)!;
    const events = await feed(d, offerId);
    expect(read["offer"].status).toBe(status);
    expect(inList["status"]).toBe(status);
    expect(events.length).toBeGreaterThan(1);
    for (const offer of [read["offer"], inList, ...events.map((e) => e["offer"])]) {
      expect(places(offer)).toEqual([]);
      for (const key of ["offerId", "tripId", "kind", "status", "version", "expiresAt", "fare", "driverEarnings", "driverTotal", "cashToCollect", "categoryId", "paymentMethod"]) expect(offer).toHaveProperty(key);
      for (const place of [PLACES.sergels, PLACES.medborgar]) expect(JSON.stringify(offer)).not.toContain(place.address);
      valid(offer);
    }
    return read;
  };
  const read = await check();
  const now = sim.clock.now;
  const phone = (await sim.db.selectFrom("drivers").select("phone").where("driver_id", "=", d.id).executeTakeFirstOrThrow()).phone!;
  sim.clock.now = new Date(now.getTime() + 40 * DAY);
  try {
    d.session = await sim.signIn(phone, "driver");
    await check();
  } finally {
    sim.clock.now = now;
    d.session = await sim.signIn(phone, "driver");
  }
  return read;
}

/** The rider books and `d` gets an offer, as the app shows it. */
async function offered(d: Driver, who: Rider = rider): Promise<{ tripId: string; offer: Json }> {
  const { tripId } = await who.book();
  await sim.db.updateTable("trips").set({ route_polyline: LINE }).where("trip_id", "=", tripId).execute();
  for (let i = 0; i < 12; i++) {
    await sim.tick();
    const offer = await d.offerFor(tripId);
    if (offer) return { tripId, offer };
    await sim.advance(5);
  }
  throw new Error("no offer");
}
async function radar(drivers: Driver[]): Promise<string> {
  const { tripId } = await rider.book();
  const sent = await owner.tripCommand(tripId, "radar-group", { expectedVersion: (await owner.trip(tripId))["version"], driverIds: drivers.map((d) => d.id) });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return tripId;
}

describe("an offer he did not take", () => {
  it("N1, N9 declined: no places in the answer, the same answer twice, none when read at once or later", async () => {
    const { offer } = await offered(a);
    const key = newKey("decline");
    const body = { expectedVersion: offer["version"], reasonCode: "too_far" };
    const first = await a.post(`/offers/${offer["offerId"]}/decline`, body, key);
    const again = await a.post(`/offers/${offer["offerId"]}/decline`, body, key);
    const newTap = await a.post(`/offers/${offer["offerId"]}/decline`, body);
    expect(first.status).toBe(200);
    expect(again.body).toEqual(first.body);
    for (const answer of [first.body, newTap.body]) {
      expect(answer["status"]).toBe("declined");
      expect(places(answer)).toEqual([]);
      valid(answer);
    }
    await expectCut(a, offer["offerId"], "declined");
  });

  it("N2, N10 missed: no places, also in the answer to a late accept", async () => {
    const { offer } = await offered(a);
    await sim.advance(60);
    const late = await a.accept(offer);
    expect(late.status).toBe(409);
    expect(late.body["projection"]).toMatchObject({ offerId: offer["offerId"], status: "expired" });
    expect(late.body["projection"]).toHaveProperty("version");
    expect(places(late.body["projection"])).toEqual([]);
    await expectCut(a, offer["offerId"], "expired");
  });

  it("N2, N10 taken by another driver: no places, also in the answer to his accept", async () => {
    await b.goOnline(PLACES.nearSergels);
    const tripId = await radar([a, b]);
    const [his, hers] = [(await a.offerFor(tripId))!, (await b.offerFor(tripId))!];
    expect((await b.accept(hers)).status).toBe(200);
    const late = await a.accept(his);
    expect(late.status).toBe(409);
    expect(late.body["projection"].status).toBe("claimed_elsewhere");
    expect(places(late.body["projection"])).toEqual([]);
    await expectCut(a, his["offerId"], "claimed_elsewhere");
  });

  it("N2 withdrawn because staff sent him another offer, and because he went offline", async () => {
    const { tripId, offer } = await offered(a);
    const sent = await owner.tripCommand(tripId, "assign", { expectedVersion: (await owner.trip(tripId))["version"], driverId: a.id });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    await expectCut(a, offer["offerId"], "withdrawn");
    const second = (await a.offerFor(tripId))!;
    expect(second["offerId"]).not.toBe(offer["offerId"]);
    await offline(a);
    await expectCut(a, second["offerId"], "withdrawn");
  });

  it("N3 the rider changes the destination after his answer: he reads neither the old nor the new one", async () => {
    const { tripId, offer } = await offered(a);
    expect((await a.decline(offer)).status).toBe(200);
    await sim.db.updateTable("trips").set({ dropoff: JSON.stringify({ address: "Nya vagen 1", lat: 59.32, lng: 18.07 }) }).where("trip_id", "=", tripId).execute();
    const text = JSON.stringify([await one(a, offer["offerId"]), await list(a, "declined"), await feed(a, offer["offerId"])]);
    expect(text).not.toContain("Nya vagen 1");
    expect(text).not.toContain(PLACES.medborgar.address);
  });

  it("N11 a next-trip offer, declined", async () => {
    const current = await offered(a, other);
    expect((await a.accept(current.offer)).status).toBe(200);
    await drive(a, current.tripId, "in_trip");
    await a.moveTo({ lat: 59.318, lng: 18.0718 });
    const next = await offered(a);
    expect(places(next.offer)).toEqual(PLACES_AND_MEASURES);
    expect((await a.decline(next.offer)).status).toBe(200);
    await expectCut(a, next.offer["offerId"], "declined");
  });

  it("N11 a booked-ride offer, declined", async () => {
    const at = new Date(sim.clock.now.getTime() + 240 * 60_000).toISOString();
    const quote = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at })).body["quotes"][0];
    const made = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "cash" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const tripId = made.body["tripId"];
    expect((await owner.tripCommand(tripId, "assign", { expectedVersion: (await owner.trip(tripId))["version"], driverId: a.id })).status).toBe(200);
    const offer = (await a.offerFor(tripId))!;
    expect(offer).toMatchObject({ reservation: true, pickup: { address: PLACES.sergels.address } });
    expect((await a.decline(offer)).status).toBe(200);
    const read = await expectCut(a, offer["offerId"], "declined");
    expect(read["offer"]).toMatchObject({ reservation: true, scheduledAt: at });
  });
});

describe("the offer feed", () => {
  it("N4 read from the start after the offer closed: every event is there with its number, none of that offer has places", async () => {
    const { offer } = await offered(a);
    const before = await feed(a, offer["offerId"]);
    expect((await a.decline(offer)).status).toBe(200);
    const json = (await a.get("/driver/offers/stream?after=0")).body["items"] as Json[];
    const numbers = (await sim.db.selectFrom("offer_events").select("sequence").where("driver_id", "=", a.id).orderBy("sequence").limit(200).execute()).map((r) => Number(r.sequence));
    expect(json.map((e) => e["sequence"])).toEqual(numbers);
    const stream = await a.offerFeed("0");
    await stream.waitFor((e) => e.data["sequence"] === numbers.at(-1));
    stream.close();
    expect(stream.events.map((e) => e.data["sequence"])).toEqual(numbers);
    for (const events of [json, stream.events.map((e) => e.data)]) {
      const his = events.filter((e) => e["offer"].offerId === offer["offerId"]);
      // The stored status is sent as stored: his first event still says open, and has no places any more.
      expect(his.map((e) => [e["kind"], e["offer"].status])).toEqual([["offer_created", "open"], ["offer_updated", "declined"]]);
      expect(his[0]).toMatchObject({ eventId: before[0]!["eventId"], sequence: before[0]!["sequence"], occurredAt: before[0]!["occurredAt"] });
      for (const e of his) {
        expect(places(e["offer"])).toEqual([]);
        valid(e["offer"]);
      }
      expect(JSON.stringify(his)).not.toContain(LINE);
    }
  });

  it("N4 the driver app's one stream reads the same feed", async () => {
    const { offer } = await offered(a);
    const from = (await feed(a, offer["offerId"]))[0]!["sequence"] - 1;
    expect((await a.decline(offer)).status).toBe(200);
    const stream = await sim.stream("/driver/stream", a.token, `${from}.0`);
    const closed = await stream.waitFor((e) => e.data["offer"]?.["offerId"] === offer["offerId"] && e.data["offer"].status === "declined");
    stream.close();
    expect(places(closed.data["offer"])).toEqual([]);
    for (const e of stream.events.filter((e) => e.data["offer"]?.["offerId"] === offer["offerId"])) expect(places(e.data["offer"])).toEqual([]);
  });

  it("N5 an open offer is whole at every door, and byte for byte what is stored", async () => {
    const stream = await a.offerFeed();
    const { tripId, offer } = await offered(a);
    const live = await stream.waitFor((e) => e.data["offer"]?.["offerId"] === offer["offerId"]);
    stream.close();
    const trip = await sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    const row = await sim.db.selectFrom("offers").selectAll().where("offer_id", "=", offer["offerId"]).executeTakeFirstOrThrow();
    expect(offer).toMatchObject({ pickup: trip.pickup, dropoff: trip.dropoff, stops: [], routePolyline: LINE, tripSeconds: trip.duration_seconds, tripMeters: trip.distance_meters, pickupMeters: row.pickup_meters, pickupEtaSeconds: row.pickup_eta_seconds });
    expect((await one(a, offer["offerId"]))["offer"]).toEqual(offer);
    const [event] = await feed(a, offer["offerId"]);
    const stored = (await sim.db.selectFrom("offer_events").select("offer").where("event_id", "=", event!["eventId"]).executeTakeFirstOrThrow()).offer;
    for (const sent of [event!["offer"], live.data["offer"]]) expect(JSON.stringify(sent)).toBe(JSON.stringify(stored));
    expect(ALWAYS_SENT.filter((k) => !(k in event!["offer"]))).toEqual([]);
    for (const o of [offer, event!["offer"]]) valid(o);
  });

  it("an offer whose time is over has no places, also before the round closes it", async () => {
    const { offer } = await offered(a);
    const ends = Date.parse(offer["expiresAt"]);
    const doors = async () => [(await one(a, offer["offerId"]))["offer"], (await list(a, "open")).find((o) => o["offerId"] === offer["offerId"])!, (await feed(a, offer["offerId"]))[0]!["offer"]] as Json[];
    sim.clock.now = new Date(ends - 1000);
    for (const o of await doors()) expect(places(o)).toEqual(PLACES_AND_MEASURES);
    for (const at of [ends, ends + 1000]) {
      sim.clock.now = new Date(at);
      const read = await doors();
      // One read answers expired, as accept would; the list and the feed send the stored status.
      expect(read.map((o) => o["status"])).toEqual(["expired", "open", "open"]);
      for (const o of read) {
        expect(places(o)).toEqual([]);
        valid(o);
      }
    }
  });

  it("two offers in one page: the open one whole, the closed one without places", async () => {
    const first = await offered(a);
    expect((await a.decline(first.offer)).status).toBe(200);
    await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("trip_id", "=", first.tripId).execute();
    const second = await offered(a, other);
    expect(places((await feed(a, first.offer["offerId"]))[0]!["offer"])).toEqual([]);
    expect(ALWAYS_SENT.every((k) => k in second.offer)).toBe(true);
    expect((await feed(a, second.offer["offerId"])).every((e) => ALWAYS_SENT.every((k) => k in e["offer"]))).toBe(true);
  });
});

describe("an offer he took", () => {
  async function won() {
    const { tripId, offer } = await offered(a);
    expect((await a.accept(offer)).status).toBe(200);
    return { tripId, offerId: offer["offerId"] as string };
  }

  it("N6 the lost-accept check of a ride that is his: claimed, whole, with the trip", async () => {
    const { tripId, offerId } = await won();
    const read = await one(a, offerId);
    expect(read["offer"].status).toBe("claimed");
    expect(places(read["offer"])).toEqual(ALWAYS_SENT);
    expect(read["trip"]).toMatchObject({ tripId, status: "accepted", driverId: a.id, pickup: { address: PLACES.sergels.address }, dropoff: { address: PLACES.medborgar.address } });
    expect(schemaProblem("OfferCheck", read)).toBeNull();
    const inList = (await list(a, "claimed")).find((o) => o["offerId"] === offerId)!;
    expect(places(inList)).toEqual(ALWAYS_SENT);
    valid(inList);
  });

  it("the feed's claimed event has no places: the accept answer has the whole trip", async () => {
    const { offerId } = await won();
    const claimed = (await feed(a, offerId)).at(-1)!;
    expect([claimed["kind"], claimed["offer"].status]).toEqual(["offer_updated", "claimed"]);
    expect(places(claimed["offer"])).toEqual([]);
    valid(claimed["offer"]);
  });

  it("N7 after he cancelled the ride", async () => {
    const { tripId, offerId } = await won();
    expect((await a.command(tripId, "cancel", { reasonCode: "vehicle_issue_before_start" })).status).toBe(200);
    const read = await expectCut(a, offerId, "claimed");
    expect(read).not.toHaveProperty("trip");
  });

  it("N7 after staff gave the ride to another driver", async () => {
    const { tripId, offerId } = await won();
    const res = await owner.tripCommand(tripId, "reassign", { expectedVersion: (await owner.trip(tripId))["version"], reasonCode: "admin_operational", note: "x" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await b.goOnline(PLACES.nearSergels);
    let hers: Json | undefined;
    for (let i = 0; i < 12 && !hers; i++) {
      await sim.tick();
      hers = await b.offerFor(tripId);
      if (!hers) await sim.advance(5);
    }
    expect((await b.accept(hers!)).status).toBe(200);
    expect(await expectCut(a, offerId, "claimed")).not.toHaveProperty("trip");
    expect(places((await one(b, hers!["offerId"]))["offer"])).toEqual(ALWAYS_SENT);
  });

  it("N8 after his own completed ride: none in the offer, his trip history as before", async () => {
    const { tripId, offerId } = await won();
    await drive(a, tripId, "in_trip");
    await sim.advance(18 * 60);
    await a.moveTo(PLACES.medborgar);
    expect((await a.command(tripId, "complete")).status).toBe(200);
    const read = await one(a, offerId);
    expect(read["offer"].status).toBe("claimed");
    expect(places(read["offer"])).toEqual([]);
    for (const e of await feed(a, offerId)) expect(places(e["offer"])).toEqual([]);
    expect(places((await list(a, "claimed")).find((o) => o["offerId"] === offerId)!)).toEqual([]);
    const history = (await a.get("/driver/trips")).body["items"] as Json[];
    expect(JSON.stringify(history.find((t) => t["tripId"] === tripId))).toContain(PLACES.medborgar.address);
  });
});

describe("staff", () => {
  it("N12 the trip's offers and the dispatch stream show a closed offer whole", async () => {
    const { tripId, offer } = await offered(a);
    expect((await a.decline(offer)).status).toBe(200);
    const shown = ((await owner.get(`/admin/trips/${tripId}/offers`)).body["items"] as Json[]).find((o) => o["offerId"] === offer["offerId"])!;
    expect(shown["status"]).toBe("declined");
    expect(places(shown)).toEqual(ALWAYS_SENT);
    const events: Json[] = [];
    for (let after = 0, more = true; more; ) {
      const page = (await owner.get(`/admin/dispatch/stream?after=${after}&limit=200`)).body["items"] as Json[];
      events.push(...page);
      more = page.length === 200;
      after = page.at(-1)?.["sequence"] ?? after;
    }
    const his = events.filter((e) => e["offer"]?.offerId === offer["offerId"]);
    expect(his.length).toBeGreaterThan(0);
    for (const e of his) expect(places(e["offer"])).toEqual(ALWAYS_SENT);
  });
});
