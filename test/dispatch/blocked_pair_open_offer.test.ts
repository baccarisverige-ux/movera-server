import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { bookAndAccept, drive, fakeOsrm, newKey, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Contract v0.18.357 (contract.json#blockedPairs.dispatch): a rider and a driver are blocked while an offer of a ride of
 * hers is already open on his phone. An offer an automatic way sent is taken back and cannot be accepted any more;
 * what staff sent by hand stays (owner 2026-11-06), a booked ride he holds stays (owner 2026-12-29), nobody is told.
 */
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let sim: Sim;
let rider: Rider;
let a: Driver;
let owner: Admin;
/** Her finished ride with driver A, the one both may rate. */
let first: string;

beforeEach(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  a = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
  first = await finished(rider, a);
});
afterEach(async () => {
  await sim.stop();
  await osrm.close();
});

async function finished(who: Rider, driver: Driver): Promise<string> {
  const { tripId } = await bookAndAccept(sim, who, driver);
  await finish(driver, tripId);
  await driver.moveTo(PLACES.nearSergels);
  return tripId;
}
async function finish(driver: Driver, tripId: string) {
  await drive(driver, tripId, "in_trip");
  await sim.advance(60);
  await driver.moveTo(PLACES.medborgar);
  await sim.advance(17 * 60);
  await driver.moveTo(PLACES.medborgar);
  const done = await driver.command(tripId, "complete");
  expect(done.status, JSON.stringify(done.body)).toBe(200);
}

type How = "admin" | "her rating" | "his rating";
async function block(how: How = "admin", tripId = first): Promise<Json> {
  const res = how === "admin" ? await owner.post(`/admin/trips/${tripId}/block-pair`, {}) : await (how === "her rating" ? rider : a).post(`/trips/${tripId}/rating`, { stars: 1, dontMatchAgain: true });
  expect(res.status, JSON.stringify(res.body)).toBe(how === "admin" ? 200 : 201);
  return res.body;
}
/** She asks for a ride and the search offers it to A. */
async function openOffer(): Promise<{ tripId: string; offer: Json }> {
  const { tripId } = await rider.book();
  await sim.tick();
  const offer = (await a.offerFor(tripId))!;
  expect(offer).toBeDefined();
  return { tripId, offer };
}
const tripRow = (tripId: string) => sim.db.selectFrom("trips").select(["driver_id", "status"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const offerRows = (tripId: string, driver: Driver) => sim.db.selectFrom("offers").select(["offer_id", "status", "source", "kind"]).where("trip_id", "=", tripId).where("driver_id", "=", driver.id).orderBy("sent_at").execute();
const versionOf = async (tripId: string) => (await owner.get(`/admin/trips/${tripId}`)).body["version"] as number;
const pause = () => sim.db.insertInto("dispatch_controls").values({ zone_id: "Z001", paused: true, mode: null, by: null, at: sim.clock.now, version: 1 }).onConflict((c) => c.column("zone_id").doUpdateSet({ paused: true })).execute();

const CLOSED = { status: 409, code: "conflict", reason: "offer_withdrawn", message: "This offer is no longer open." };
/** Every offer that was taken back answers so today: the version he last saw "changed", the newest one "is no longer open". */
async function expectClosed(offer: Json) {
  const stale = await a.accept(offer);
  expect(stale.status).toBe(409);
  expect(stale.body).toMatchObject({ code: "version_mismatch", message: "This offer changed.", projection: { status: "withdrawn" } });
  expect(answerOf(await a.accept({ ...offer, version: offer["version"] + 1 }))).toEqual(CLOSED);
}
const answerOf = (res: { status: number; body: Json }) => ({ status: res.status, code: res.body["code"], reason: res.body["reason"], message: res.body["message"] });

describe("an automatic offer that is open when the pair is blocked", () => {
  it("control: without a block he takes it", async () => {
    const { tripId, offer } = await openOffer();
    expect((await a.accept(offer)).status).toBe(200);
    expect((await tripRow(tripId)).driver_id).toBe(a.id);
  });

  for (const how of ["admin", "her rating", "his rating"] as const) {
    it(`N1, N2: blocked by ${how}: the offer is taken back and his accept gets the everyday answer`, async () => {
      const { tripId, offer } = await openOffer();
      await block(how);
      expect(await a.offerFor(tripId)).toBeUndefined();
      expect((await offerRows(tripId, a)).map((o) => o.status)).toEqual(["withdrawn"]);
      await expectClosed(offer);
      expect((await tripRow(tripId)).driver_id).toBeNull();
    });
  }

  it("an offer that is still open for a blocked pair (made before this version) is refused the same way", async () => {
    const { tripId, offer } = await openOffer();
    await sim.db.insertInto("blocked_pairs").values({ pair_id: "bpr_before", rider_id: rider.id, driver_id: a.id, blocked_by: "admin", reason: null, trip_id: first, admin_id: null, at: sim.clock.now }).execute();
    const res = await a.accept(offer);
    expect(answerOf(res)).toEqual(CLOSED);
    expect(res.body["projection"]).toMatchObject({ offerId: offer["offerId"], status: "withdrawn" });
    expect(res.body["projection"]).not.toHaveProperty("pickup");
    expect((await tripRow(tripId)).driver_id).toBeNull();
  });

  it("N3: the next driver is asked at the next round", async () => {
    const { tripId } = await openOffer();
    const b = await sim.driver(2, PLACES.nearSergels);
    await block();
    await sim.tick();
    const next = await b.offerFor(tripId);
    expect(next).toBeDefined();
    expect((await b.accept(next!)).status).toBe(200);
    expect((await offerRows(tripId, a)).length).toBe(1);
  });

  it("N3: with nobody else the search goes on and ends as 'no driver', and he is never asked again", async () => {
    const { tripId } = await openOffer();
    await block();
    await sim.tick();
    expect((await tripRow(tripId)).status).toBe("searching");
    await sim.advance(30 * 60);
    expect((await tripRow(tripId)).status).toBe("expired");
    expect((await offerRows(tripId, a)).length).toBe(1);
    expect(sim.timerErrors).toEqual([]);
  });

  it("another driver's open offer of the same ride stays open", async () => {
    const b = await sim.driver(2, PLACES.nearSergels);
    await sim.publish(owner, "dispatch", "Z001", (d) => ({ ...d, start: { mode: "radar", nearKm: 2 } }));
    const { tripId } = await openOffer();
    const his = await b.offerFor(tripId);
    expect(his).toBeDefined();
    await block();
    expect(await a.offerFor(tripId)).toBeUndefined();
    expect((await tripRow(tripId)).status).toBe("offered");
    expect((await b.accept(his!)).status).toBe(200);
  });

  it("his open offer of ANOTHER rider's ride stays open", async () => {
    const other = await sim.rider(1);
    const { tripId } = await other.book();
    await sim.tick();
    const offer = (await a.offerFor(tripId))!;
    await block();
    expect((await a.accept(offer)).status).toBe(200);
  });

  it("N11: Support undoes the pair: a later offer reaches him, the closed one stays closed", async () => {
    const { tripId, offer } = await openOffer();
    const pair = await block();
    expect((await owner.send("DELETE", `/admin/blocked-pairs/${pair["pairId"]}`, {})).status).toBe(204);
    await expectClosed(offer);
    await sim.tick();
    const again = (await a.offerFor(tripId))!;
    expect(again).toBeDefined();
    expect(again["offerId"]).not.toBe(offer["offerId"]);
    expect((await a.accept(again)).status).toBe(200);
  });
});

describe("what staff sent by hand stays as it is", () => {
  it("N4: a hand Assign offer, then the block: he may take it", async () => {
    await pause();
    const { tripId } = await rider.book();
    const sent = await owner.tripCommand(tripId, "assign", { expectedVersion: await versionOf(tripId), driverId: a.id });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const offer = (await a.offerFor(tripId))!;
    await block();
    expect(await a.offerFor(tripId)).toBeDefined();
    expect((await a.accept(offer)).status).toBe(200);
  });

  it("N5: a Radar offer to chosen drivers, then the block: he may take it", async () => {
    await pause();
    const { tripId } = await rider.book();
    const sent = await owner.tripCommand(tripId, "radar-group", { expectedVersion: await versionOf(tripId), driverIds: [a.id] });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const offer = (await a.offerFor(tripId))!;
    await block();
    expect((await a.accept(offer)).status).toBe(200);
  });

  it("staff press Radar on him while his automatic offer is open: he keeps that one, so the block takes it back; sent again it stays", async () => {
    const { tripId, offer } = await openOffer();
    const radar = async () => owner.tripCommand(tripId, "radar-group", { expectedVersion: await versionOf(tripId), driverIds: [a.id] });
    expect((await radar()).status).toBe(200);
    expect(await offerRows(tripId, a)).toEqual([{ offer_id: offer["offerId"], status: "open", source: "system", kind: "radar" }]);
    await block();
    expect(await a.offerFor(tripId)).toBeUndefined();
    await pause();
    await sim.tick();
    expect((await radar()).status).toBe(200);
    const again = (await a.offerFor(tripId))!;
    expect(again["source"]).toBe("admin");
    expect((await a.accept(again)).status).toBe(200);
  });

  /** N6, measured only: these two sends wait for the owner's word, so the test only says that this change leaves them alone. */
  for (const way of ["a saved group", "an area"] as const) {
    it(`N6 (measured): an offer sent to ${way} is left as it was`, async () => {
      await pause();
      const target = way === "a saved group" ? { groupId: (await owner.post("/admin/dispatch/groups", { country: "SE", name: "Group", driverIds: [a.id] })).body["groupId"] } : await area();
      const { tripId } = await rider.book();
      const sent = await owner.tripCommand(tripId, "radar-group", { expectedVersion: await versionOf(tripId), ...target });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      const before = await offerRows(tripId, a);
      await block();
      expect(await offerRows(tripId, a)).toEqual(before);
      expect(before.map((o) => o.source)).toEqual(["admin"]);
    });
  }
  async function area() {
    const zone = await owner.post("/admin/dispatch/radar-zones", { zoneId: "Z001", name: "Area", polygon: [[59.332, 18.063], [59.332, 18.068], [59.335, 18.068], [59.335, 18.063]] });
    const rule = await owner.post("/admin/dispatch/radar-rules", { country: "SE", name: "Rule", radarZoneIds: [zone.body["radarZoneId"]], seconds: 20, maxDrivers: 5, repeat: false });
    return { radarZoneId: zone.body["radarZoneId"], ruleId: rule.body["ruleId"] };
  }
});

describe("rides he already has", () => {
  async function bookLater(minutes: number): Promise<string> {
    const scheduledAt = new Date(sim.clock.now.getTime() + minutes * 60_000).toISOString();
    const quote = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt })).body["quotes"][0];
    const res = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt, paymentMethod: "cash" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body["tripId"];
  }

  it("N7: a booked ride of hers that he holds stays his", async () => {
    const tripId = await bookLater(24 * 60);
    const take = await a.post(`/driver/reservations/${tripId}/accept`, { expectedVersion: await versionOf(tripId) });
    expect(take.status, JSON.stringify(take.body)).toBe(200);
    const before = await tripRow(tripId);
    await block();
    await sim.tick();
    expect(await tripRow(tripId)).toEqual(before);
    expect(before.driver_id).toBe(a.id);
  });

  it("N8: a next-trip offer while he drives another rider is taken back; his current ride goes on", async () => {
    const other = await sim.rider(1);
    const current = (await bookAndAccept(sim, other, a)).tripId;
    await drive(a, current, "in_trip");
    await a.moveTo({ lat: 59.318, lng: 18.0718 });
    const { tripId, offer } = await openOffer();
    const before = await tripRow(current);
    await block();
    expect(await a.offerFor(tripId)).toBeUndefined();
    await expectClosed(offer);
    expect(await tripRow(current)).toEqual(before);
    await sim.advance(17 * 60);
    await a.moveTo(PLACES.medborgar);
    expect((await a.command(current, "complete")).status).toBe(200);
  });

  it("N9: blocked during their live ride: the ride goes on to its end; only the open offer of her next ride is taken back", async () => {
    await sim.publish(owner, "dispatch", "Z001", (d) => ({ ...d, bookedNext: { on: true, withinMin: 60 } }));
    const live = (await bookAndAccept(sim, rider, a)).tripId;
    await drive(a, live, "in_trip");
    await a.moveTo({ lat: 59.318, lng: 18.0718 });
    const later = await bookLater(40);
    await sim.advance(60);
    await a.moveTo({ lat: 59.318, lng: 18.0718 });
    for (let i = 0; i < 20 && !(await a.offerFor(later)); i++) await sim.advance(30);
    const offer = (await a.offerFor(later))!;
    expect(offer).toBeDefined();
    const before = await tripRow(live);
    await block("admin", live);
    expect(await tripRow(live)).toEqual(before);
    expect(before.driver_id).toBe(a.id);
    await expectClosed(offer);
    await sim.advance(17 * 60);
    await a.moveTo(PLACES.medborgar);
    expect((await a.command(live, "complete")).status).toBe(200);
  });
});

describe("N10: the block and his accept at the same moment, on two server copies", () => {
  it("either the ride is his with its offer claimed, or the accept is refused and the offer is closed", async () => {
    const second = await buildApp({ env: sim.env, logger: false, db: sim.db, clock: () => sim.clock.now });
    try {
      for (let round = 0; round < 12; round++) {
        await sim.db.deleteFrom("blocked_pairs").execute();
        const { tripId, offer } = await openOffer();
        await owner.get("/admin/auth/me");
        const accept = () => a.accept(offer).then((r) => r.status);
        const blocked = () => second.inject({ method: "POST", url: `/api/v1/admin/trips/${first}/block-pair`, headers: { authorization: `Bearer ${owner.token}`, "content-type": "application/json", "idempotency-key": newKey() }, payload: {} }).then((r) => r.statusCode);
        const [answer, done] = round % 2 === 0 ? await Promise.all([accept(), blocked()]) : await Promise.all([blocked(), accept()]).then(([y, x]) => [x, y] as const);
        expect(done).toBe(200);
        const [row, [his]] = [await tripRow(tripId), await offerRows(tripId, a)];
        const got = { answer, his: row.driver_id === a.id, offer: his!.status };
        expect([{ answer: 200, his: true, offer: "claimed" }, { answer: 409, his: false, offer: "withdrawn" }]).toContainEqual(got);
        expect((await rider.command(tripId, "cancel", { reasonCode: "plans_changed" })).status).toBe(200);
        await sim.advance(5);
        await a.moveTo(PLACES.nearSergels);
      }
    } finally {
      await second.close();
    }
  });
});

describe("the block waits for a round under way", () => {
  it("an offer being sent to him at the moment of the block is taken back too", async () => {
    await pause();
    const { tripId } = await rider.book();
    await sim.tick();
    let blocked: Promise<Json> | undefined;
    await sim.db.transaction().execute(async (trx) => {
      const trip = await trx.selectFrom("trips").selectAll().where("trip_id", "=", tripId).forNoKeyUpdate().executeTakeFirstOrThrow();
      blocked = block();
      await new Promise((r) => setTimeout(r, 300));
      await trx.insertInto("offers").values({
        offer_id: "ofr_under_way", trip_id: tripId, driver_id: a.id, kind: "exclusive", round: 1, group_id: null, reason_code: null, currency: trip.currency, fare_minor: trip.fare_minor,
        driver_earnings_minor: 100, pickup_pay_minor: 0, pickup_meters: 100, pickup_eta_seconds: 60, sent_at: sim.clock.now, expires_at: new Date(sim.clock.now.getTime() + 15_000), answered_at: null, decline_reason: null,
      }).execute();
    });
    await blocked;
    expect((await offerRows(tripId, a)).map((o) => [o.offer_id, o.status])).toEqual([["ofr_under_way", "withdrawn"]]);
    expect(await a.offerFor(tripId)).toBeUndefined();
  });
});

describe("N12, N13: he is never told", () => {
  /** Everything his app can read after the offer went, without ids and times. */
  async function whatHeReads(close: (tripId: string) => Promise<void>) {
    const { tripId, offer } = await openOffer();
    const last = Number((await sim.db.selectFrom("drivers").select("offer_seq").where("driver_id", "=", a.id).executeTakeFirstOrThrow()).offer_seq);
    const notices = async () => (await a.get("/notifications")).body;
    const bell = JSON.stringify(await notices());
    await close(tripId);
    const clean = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(tripId, "TRIP").replaceAll(offer["offerId"], "OFFER").replace(/"\d{4}-\d\d-\d\dT[^"]+"/g, '"TIME"')) as Json;
    const events = await sim.db.selectFrom("offer_events").select(["kind", "offer"]).where("driver_id", "=", a.id).where("sequence", ">", String(last) as never).orderBy("sequence").execute();
    const check = await a.get(`/driver/offers/${offer["offerId"]}`);
    return { tripId, seen: clean({ events, open: await a.offers(), check: { status: check.status, body: check.body }, accept: await a.accept(offer).then((r) => ({ status: r.status, body: r.body })) }), sameBell: JSON.stringify(await notices()) === bell };
  }

  it("after a block he reads exactly what he reads when the rider cancels, and no place of the ride", async () => {
    const everyday = await whatHeReads(async (tripId) => {
      expect((await rider.command(tripId, "cancel", { reasonCode: "plans_changed" })).status).toBe(200);
    });
    await sim.advance(5);
    await a.moveTo(PLACES.nearSergels);
    const blocked = await whatHeReads(async () => void (await block()));
    expect(everyday.seen["events"]).toHaveLength(1);
    const same = (v: Json) => JSON.parse(JSON.stringify(v).replace(/"(requestId|traceId)":"[^"]*"/g, '"$1":"ID"').replace(/"groupId":"[^"]*"/g, '"groupId":"ID"')) as Json;
    expect(same(blocked.seen)).toEqual(same(everyday.seen));
    expect([everyday.sameBell, blocked.sameBell]).toEqual([true, true]);
    for (const field of ["pickup", "dropoff", "stops", "routePolyline", "pickupMeters", "tripMeters"]) {
      expect(JSON.stringify(blocked.seen)).not.toContain(`"${field}"`);
    }
    expect(JSON.stringify(blocked.seen).toLowerCase()).not.toMatch(/block|pair/);
  });

  it("the offer taken back is no missed offer: it counts nowhere against him", async () => {
    const { tripId } = await openOffer();
    await block();
    const rows = await sim.db.selectFrom("offers").select(["status", "decline_reason"]).where("trip_id", "=", tripId).where("driver_id", "=", a.id).execute();
    expect(rows).toEqual([{ status: "withdrawn", decline_reason: null }]);
    expect((await a.get("/driver/profile")).body["onlineStatus"]).toBe("online");
  });
});
