import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * A queued next trip becomes a driver's current trip only if he may drive at that moment (account active, car and fleet
 * approved, no required paper past its end date). Otherwise it goes back to dispatch without him, as rule l12 does when
 * his car is lost (contract.json#lifecycle0_18_50.l12).
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let owner: Admin;
let rider: Rider;
let other: Rider;
let third: Rider;
let a: Driver;
let b: Driver;
let cars: Array<{ vehicle_id: string; driver_id: string | null }>;
const NEAR_DROP = { lat: 59.318, lng: 18.0718 }; // ~80 % of the way: a next trip may be offered
const ENDED = ["completed", "cancelled_by_rider", "cancelled_by_admin", "expired", "cancelled_by_system", "no_show", "failed", "cancelled_by_driver"] as const;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-11-05T05:00:00Z") });
  rider = await sim.rider(0);
  other = await sim.rider(1);
  third = await sim.rider(2);
  a = await sim.driver(1, PLACES.nearSergels);
  b = await sim.driver(2, PLACES.odenplan);
  owner = await sim.owner();
  cars = await sim.db.selectFrom("vehicles").select(["vehicle_id", "driver_id"]).execute();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", [...ENDED]).execute();
  await sim.db.updateTable("offers").set({ status: "withdrawn" }).where("status", "=", "open").execute();
  await sim.db.updateTable("fleets").set({ status: "approved" }).execute();
  await sim.db.updateTable("vehicles").set({ status: "approved" }).execute();
  // A blocked fleet takes the cars from its free drivers.
  for (const c of cars) {
    await sim.db.updateTable("vehicles").set({ driver_id: c.driver_id }).where("vehicle_id", "=", c.vehicle_id).execute();
    await sim.db.updateTable("drivers").set({ vehicle_id: c.vehicle_id }).where("driver_id", "=", c.driver_id).execute();
  }
  await sim.db.updateTable("documents").set({ status: "approved", expires_at: null }).execute();
  await sim.db.updateTable("drivers").set({ account_status: "active", offline_reason: null, offline_after_trip: false, next_trips_off: false }).where("driver_id", "in", [a.id, b.id]).execute();
  await sim.db.updateTable("drivers").set({ online_status: "online", online_since: sim.clock.now }).where("driver_id", "=", a.id).execute();
  // Only A is around, so every offer of a case is his or nobody's.
  await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", b.id).execute();
  await sim.advance(5);
  await a.moveTo(PLACES.nearSergels);
});

const row = (id: string) => sim.db.selectFrom("trips").select(["status", "driver_id", "next_after_trip_id", "cancelled_driver_ids", "fare_minor", "search_started_at"]).where("trip_id", "=", id).executeTakeFirstOrThrow();
const driverRow = (d: Driver) => sim.db.selectFrom("drivers").select(["online_status", "account_status", "offline_reason", "vehicle_id", "fleet_id"]).where("driver_id", "=", d.id).executeTakeFirstOrThrow();
const ok = (res: { status: number; body: Json }) => expect(res.status, JSON.stringify(res.body)).toBe(200);

/** A has one rider on board, near the drop-off. */
async function onBoard(): Promise<string> {
  const cur = await other.book();
  await sim.tick();
  ok(await a.accept((await a.offerFor(cur.tripId))!));
  await drive(a, cur.tripId, "in_trip");
  await a.moveTo(NEAR_DROP);
  return cur.tripId;
}
async function nextOffer(who: Rider): Promise<{ tripId: string; offer: Json }> {
  const { tripId } = await who.book();
  await sim.tick();
  const offer = await a.offerFor(tripId);
  expect(offer?.["kind"], "an Exclusive next-trip offer").toBe("exclusive");
  return { tripId, offer: offer! };
}
/** A has one rider on board and the next rider's trip queued behind it. */
async function currentAndQueued() {
  const cur = await onBoard();
  const { tripId: next, offer } = await nextOffer(rider);
  ok(await a.accept(offer));
  expect(await row(next)).toMatchObject({ status: "accepted", driver_id: a.id, next_after_trip_id: cur });
  return { cur, next };
}
async function setAccount(accountStatus: "active" | "on_hold" | "suspended") {
  const { version } = (await owner.get(`/admin/drivers/${a.id}`)).body;
  ok(await owner.post(`/admin/drivers/${a.id}/status`, { expectedVersion: version, accountStatus, note: "checked by the office" }));
}
async function reviewCar(decision: "blocked" | "approved") {
  const vehicleId = (await driverRow(a)).vehicle_id!;
  const { version } = await sim.db.selectFrom("vehicles").select("version").where("vehicle_id", "=", vehicleId).executeTakeFirstOrThrow();
  ok(await owner.post(`/admin/vehicles/${vehicleId}/review`, { expectedVersion: version, decision, note: "brakes" }));
}
async function blockFleet() {
  const fleetId = (await driverRow(a)).fleet_id!;
  const { version } = await sim.db.selectFrom("fleets").select("version").where("fleet_id", "=", fleetId).executeTakeFirstOrThrow();
  ok(await owner.post(`/admin/fleets/${fleetId}/review`, { expectedVersion: version, decision: "blocked", note: "checked by the office" }));
}
async function complete(tripId: string) {
  await sim.advance(60);
  await a.moveTo(PLACES.medborgar);
  const done = await a.command(tripId, "complete");
  expect(done.body["status"], JSON.stringify(done.body)).toBe("completed");
  await sim.tick();
}
/** The next rider's trip looks for another driver; he is offline with the real reason. */
async function expectLeftHim(next: string, reason: string) {
  const t = await row(next);
  expect(t).toMatchObject({ driver_id: null, next_after_trip_id: null });
  expect(["searching", "offered"]).toContain(t.status);
  expect(t.cancelled_driver_ids).toContain(a.id);
  expect(await driverRow(a)).toMatchObject({ online_status: "offline", offline_reason: reason });
  // The server sent it back, not he: nothing on his cancel record.
  expect(await sim.db.selectFrom("driver_cancels").select("reason_code").where("trip_id", "=", next).execute()).toEqual([]);
}

describe("a driver who may not drive at the end of his trip", () => {
  it("control: without a queued trip he is offline after the current one", async () => {
    const cur = await onBoard();
    await setAccount("suspended");
    await complete(cur);
    expect(await driverRow(a)).toMatchObject({ online_status: "offline", offline_reason: "account_status" });
  });

  it("suspended: the queued trip goes back to dispatch, its rider is told, and he cannot drive it", async () => {
    const { cur, next } = await currentAndQueued();
    await setAccount("suspended");
    await sim.tick();
    expect(await row(cur), "the ride already going runs to its end").toMatchObject({ driver_id: a.id });
    await complete(cur);
    await expectLeftHim(next, "account_status");
    const moments = (await sim.db.selectFrom("notifications").select("data").where("trip_id", "=", next).where("audience", "=", "rider").where("kind", "=", "trip_update").execute()).map((n) => (n.data as { moment?: string }).moment);
    expect(moments).toContain("driver_changed");
    expect((await rider.trip(next))["driver"] ?? null).toBeNull();
    await sim.advance(300);
    await expect(drive(a, next, "in_trip")).rejects.toThrow();
    expect((await row(next)).status).not.toBe("in_trip");
  });

  it("suspended: another driver near gets the queued trip's rider", async () => {
    const { cur, next } = await currentAndQueued();
    await setAccount("suspended");
    await b.goOnline(PLACES.nearSergels);
    await complete(cur);
    const offer = await b.offerFor(next);
    expect(offer, "the free driver near is asked").toBeDefined();
    ok(await b.accept(offer!));
    expect(await row(next)).toMatchObject({ status: "accepted", driver_id: b.id, next_after_trip_id: null });
  });

  it("car blocked: the queued trip is not started with that car", async () => {
    const { cur, next } = await currentAndQueued();
    await reviewCar("blocked");
    await complete(cur);
    await expectLeftHim(next, "vehicle_blocked");
  });

  it("N1 account on hold: the same", async () => {
    const { cur, next } = await currentAndQueued();
    await setAccount("on_hold");
    await complete(cur);
    await expectLeftHim(next, "account_status");
  });

  it("N2 fleet blocked: the same", async () => {
    const { cur, next } = await currentAndQueued();
    await blockFleet();
    await complete(cur);
    await expectLeftHim(next, "fleet_removed");
  });

  it("N3 car blocked and approved again before the end: the queued trip starts for him", async () => {
    const { cur, next } = await currentAndQueued();
    await reviewCar("blocked");
    await sim.advance(30);
    await reviewCar("approved");
    await complete(cur);
    expect(await row(next)).toMatchObject({ status: "accepted", driver_id: a.id, next_after_trip_id: null });
    expect((await driverRow(a)).online_status).toBe("on_trip");
  });

  it("N4 a required paper runs out during the trip: the same", async () => {
    const { cur, next } = await currentAndQueued();
    const ends = new Date(sim.clock.now.getTime() + 30_000);
    await sim.db.updateTable("documents").set({ expires_at: ends }).where("owner_kind", "=", "driver").where("owner_id", "=", a.id).where("type", "=", "driving_license").execute();
    await complete(cur); // a minute later
    await expectLeftHim(next, "documents_expired");
  });
});

describe("N5: however the current trip ends, a suspended driver does not get the queued one", () => {
  const ends: Array<[string, (cur: string) => Promise<{ status: number; body: Json }>]> = [
    ["the rider ends it early", (cur) => other.command(cur, "end-early")],
    ["the driver cancels on board", (cur) => a.command(cur, "cancel", { reasonCode: "vehicle_issue_on_trip" })],
    ["the admin completes it", async (cur) => owner.tripCommand(cur, "complete", { expectedVersion: (await owner.get(`/admin/trips/${cur}`)).body.version, note: "office" })],
    ["the admin cancels it", async (cur) => owner.tripCommand(cur, "cancel", { expectedVersion: (await owner.get(`/admin/trips/${cur}`)).body.version, reasonCode: "admin_safety", note: "office" })],
  ];
  it.each(ends)("%s", async (_name, end) => {
    const { cur, next } = await currentAndQueued();
    await setAccount("suspended");
    await sim.advance(60);
    ok(await end(cur));
    await sim.tick();
    await expectLeftHim(next, "account_status");
  });

  it("the rider does not show up", async () => {
    // A next trip is offered only with the rider on board, so this order is set up in the table: B takes the next
    // rider's trip, then it is put behind A's trip, where A waits at the pickup.
    const cur = (await other.book()).tripId;
    await sim.tick();
    ok(await a.accept((await a.offerFor(cur))!));
    await drive(a, cur, "arrived");
    await b.goOnline(PLACES.odenplan);
    const next = (await rider.book()).tripId;
    await sim.tick();
    ok(await b.accept((await b.offerFor(next))!));
    await sim.db.updateTable("trips").set({ driver_id: a.id, next_after_trip_id: cur }).where("trip_id", "=", next).execute();
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", b.id).execute();
    await setAccount("suspended");
    const { waiting } = await sim.db.selectFrom("trips").select("waiting").where("trip_id", "=", cur).executeTakeFirstOrThrow();
    await sim.advance((Date.parse((waiting as { noShowAt: string }).noShowAt) - sim.clock.now.getTime()) / 1000 + 5);
    const res = await a.command(cur, "no-show", { reasonCode: "rider_no_show" });
    ok(res);
    expect(res.body["status"]).toBe("no_show");
    await sim.tick();
    await expectLeftHim(next, "account_status");
  });
});

describe("taking a next trip while not allowed to drive", () => {
  it("N6 suspended with the offer still open on his phone: refused", async () => {
    const cur = await onBoard();
    const { tripId, offer } = await nextOffer(rider);
    await setAccount("suspended"); // the job that withdraws his offers has not run yet
    const res = await a.accept(offer);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect((await row(tripId)).driver_id).toBeNull();
    expect(await row(cur)).toMatchObject({ driver_id: a.id });
  });

  it("N7 car blocked with the offer still open on his phone: refused", async () => {
    await onBoard();
    const { tripId, offer } = await nextOffer(rider);
    await reviewCar("blocked");
    await sim.tick();
    const res = await a.accept(offer);
    expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([409, "driver_not_available"]);
    expect((await row(tripId)).driver_id).toBeNull();
  });

  it("N7 fleet blocked with the offer still open on his phone: refused", async () => {
    await onBoard();
    const { tripId, offer } = await nextOffer(rider);
    await blockFleet();
    await sim.tick();
    const res = await a.accept(offer);
    expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([409, "driver_not_available"]);
    expect((await row(tripId)).driver_id).toBeNull();
  });

  it("N8 two next-trip offers accepted at the same moment: one is queued, never two", async () => {
    await onBoard();
    const { tripId: first, offer } = await nextOffer(rider);
    const second = (await third.book()).tripId;
    await sim.tick();
    expect(await a.offerFor(second), "one next-trip offer at a time").toBeUndefined();
    // So the second open offer is put in the table: the same one, for the other trip.
    const sent = await sim.db.selectFrom("offers").selectAll().where("offer_id", "=", offer["offerId"] as string).executeTakeFirstOrThrow();
    await sim.db.insertInto("offers").values({ ...sent, offer_id: `${sent.offer_id}X`, trip_id: second } as never).execute();
    const offers = (await a.offers()).filter((o) => [first, second].includes(o["tripId"] as string));
    expect(offers).toHaveLength(2);
    const answers = await Promise.all(offers.map((o) => a.accept(o)));
    expect(answers.filter((r) => r.status === 200)).toHaveLength(1);
    const queued = await sim.db.selectFrom("trips").select("trip_id").where("driver_id", "=", a.id).where("next_after_trip_id", "is not", null).where("status", "=", "accepted").execute();
    expect(queued).toHaveLength(1);
  });

  it("N8 two queued trips in the table: both leave a suspended driver", async () => {
    const { cur, next } = await currentAndQueued();
    const second = (await third.book()).tripId;
    await sim.db.updateTable("trips").set({ status: "accepted", driver_id: a.id, accepted_at: sim.clock.now, next_after_trip_id: cur }).where("trip_id", "=", second).execute();
    await setAccount("suspended");
    await complete(cur);
    await expectLeftHim(next, "account_status");
    await expectLeftHim(second, "account_status");
  });
});

describe("the released trip", () => {
  it("N9 two completes at the same moment: released once, one search, one offer per driver", async () => {
    const { cur, next } = await currentAndQueued();
    await setAccount("suspended");
    await b.goOnline(PLACES.nearSergels);
    await sim.advance(60);
    await a.moveTo(PLACES.medborgar);
    const { version } = await a.trip(cur);
    const sameKey = `same-complete-${cur}`;
    const answers = await Promise.all([a.command(cur, "complete", { expectedVersion: version }, sameKey), a.command(cur, "complete", { expectedVersion: version }, sameKey), a.command(cur, "complete", { expectedVersion: version })]);
    expect(answers.some((r) => r.status === 200)).toBe(true);
    await sim.tick();
    await expectLeftHim(next, "account_status");
    const searching = await sim.db.selectFrom("trip_events").select("version").where("trip_id", "=", next).where("kind", "=", "trip_projection").where("occurred_at", ">=", sim.clock.now).execute();
    expect(new Set(searching.map((e) => e.version)).size, "each version told once").toBe(searching.length);
    const pushes = (await sim.db.selectFrom("notifications").select("data").where("trip_id", "=", next).where("audience", "=", "rider").where("kind", "=", "trip_update").execute()).filter((n) => (n.data as { moment?: string }).moment === "driver_changed");
    expect(pushes, "the rider is told once").toHaveLength(1);
    expect((await row(next)).search_started_at).toEqual(sim.clock.now);
    const sent = await sim.db.selectFrom("offers").select("driver_id").where("trip_id", "=", next).where("driver_id", "=", b.id).execute();
    expect(sent).toHaveLength(1);
    expect(await sim.db.selectFrom("earnings_entries").select("kind").where("trip_id", "=", cur).where("kind", "=", "trip").execute()).toHaveLength(1);
  });

  it("N10 the next rider's price does not change", async () => {
    const { cur, next } = await currentAndQueued();
    const before = { row: (await row(next)).fare_minor, seen: (await rider.trip(next))["fare"] };
    await setAccount("suspended");
    await complete(cur);
    await expectLeftHim(next, "account_status");
    expect({ row: (await row(next)).fare_minor, seen: (await rider.trip(next))["fare"] }).toEqual(before);
  });

  it("N11 active again later: he is not offered that trip again", async () => {
    const { cur, next } = await currentAndQueued();
    await setAccount("suspended");
    await complete(cur);
    await setAccount("active");
    await a.goOnline(PLACES.nearSergels);
    await sim.advance(60);
    expect((await driverRow(a)).online_status).toBe("online");
    expect(await a.offerFor(next)).toBeUndefined();
    await expect(row(next)).resolves.toMatchObject({ driver_id: null });
  });

  it("N12 a booked ride he holds is not started for a suspended driver at the end of his trip", async () => {
    const at = new Date(sim.clock.now.getTime() + 180 * 60_000).toISOString();
    const quote = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at })).body["quotes"][0];
    const booked = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "cash" });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const held = booked.body["tripId"] as string;
    ok(await a.post(`/driver/reservations/${held}/accept`, { expectedVersion: booked.body["version"] }));
    const cur = await onBoard();
    // The time to leave for the booked pickup has come.
    const { reservation } = await sim.db.selectFrom("trips").select("reservation").where("trip_id", "=", held).executeTakeFirstOrThrow();
    await sim.db.updateTable("trips").set({ reservation: JSON.stringify({ ...(reservation as Json), leaveAt: sim.clock.now.toISOString() }) }).where("trip_id", "=", held).execute();
    await setAccount("suspended");
    await complete(cur);
    expect((await row(held)).status).toBe("accepted");
    expect((await driverRow(a)).online_status).toBe("offline");
  });
});
