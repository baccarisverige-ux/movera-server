import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * TEN OF TEN, point 5 (J-2c): what a ride does with settings whose money is in another currency. They cannot be set up
 * any more (config/settings_currency.test.ts); a document from before is put straight into the store here. It must never
 * stop a ride, and its numbers are never used as if they were in the ride's currency.
 */
type Doc = "country_rules" | "rider_app_config" | "driver_app_config";
const Z = "Z001";
const eur = (amountMinor: number) => ({ amountMinor, currency: "EUR" });
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
let sim: Sim;
let owner: Admin;
let rider: Rider;
let driver: Driver;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;

const scopeOf = (scope: string): Json => (scope.length === 2 ? { country: scope } : { zoneId: scope });
/** The normal way in: save and publish. Gives the first refusal, or null. */
const setUp = async (doc: Doc, change: (document: Json) => void): Promise<string | null> => {
  const { version, document } = (await owner.get(`/admin/config/${doc}?zoneId=${Z}`)).body;
  change(document);
  const saved = await owner.put(`/admin/config/${doc}`, { ...scopeOf(Z), expectedVersion: version, document });
  if (saved.status !== 200) return `${saved.status} ${String(saved.body["reason"])}`;
  const done = await owner.post(`/admin/config/${doc}/publish`, { ...scopeOf(Z), expectedVersion: saved.body["version"] });
  return done.status === 200 ? null : `${done.status} ${String(done.body["reason"])}`;
};
/** Refused now; then live all the same, as one from before. */
const liveFromBefore = async (doc: Doc, change: (document: Json) => void) => {
  const answer = await setUp(doc, change);
  const row = await sim.db.selectFrom("config_live").select("document").where("doc", "=", doc).where("zone_id", "=", Z).executeTakeFirstOrThrow();
  const document = structuredClone(row.document) as Json;
  change(document);
  await sim.db.updateTable("config_live").set({ document: JSON.stringify(document) }).where("doc", "=", doc).where("zone_id", "=", Z).execute();
  expect.soft(answer).toBe("400 invalid_document");
};
/** One ride at a time: what an earlier story left open is ended, its fee forgiven. */
const fresh = async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  await sim.db.updateTable("offers").set({ status: "withdrawn" }).where("answered_at", "is", null).execute();
  await sim.db.updateTable("riders").set({ outstanding_minor: 0, outstanding_source_trip_id: null }).execute();
  await driver.moveTo(PLACES.nearSergels);
};
const entries = async (tripId: string) => sim.db.selectFrom("earnings_entries").select(["kind", "amount_minor", "currency"]).where("trip_id", "=", tripId).where("kind", "=", "pickup_pay").execute();

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8_000, duration: 1_080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  owner = await sim.owner();
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  for (const doc of ["country_rules", "rider_app_config", "driver_app_config"] as Doc[]) expect(await setUp(doc, () => undefined)).toBeNull();
}, 120_000);
afterAll(async () => {
  await sim?.stop();
  await osrm?.close();
});

describe("a ride under settings in another currency", () => {
  it.each(["min", "max"])("a live ride with a cancel fee %s in another currency is accepted and driven, and has no cancel fee", async (limit) => {
    await fresh();
    await liveFromBefore("rider_app_config", (document) => void (document["cancelFees"]["live"]["economy"] = { freeMin: 2, type: "fixed", value: 3_500, min: null, max: null, [limit]: eur(1_000) }));
    const booked = await rider.book();
    expect(booked.res.status).toBe(201);
    await sim.tick();
    const accepted = await driver.accept((await driver.offerFor(booked.tripId))!);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    const page = await rider.get(`/trips/${booked.tripId}`);
    expect([page.status, page.body["status"], page.body["terms"]?.["cancelRule"] ?? null]).toEqual([200, "accepted", null]);
    await sim.advance(180); // past the free minutes
    await driver.heartbeat();
    expect((await rider.get(`/trips/${booked.tripId}`)).status).toBe(200);
    const cancelled = await rider.command(booked.tripId, "cancel", { reasonCode: "plans_changed" });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body["cancellation"]?.["fee"]?.["amountMinor"] ?? 0).toBe(0);
  });

  it("the same rule in the zone's own currency is charged as before", async () => {
    await fresh();
    expect(await setUp("rider_app_config", (document) => void (document["cancelFees"]["live"]["economy"] = { freeMin: 2, type: "fixed", value: 3_500, min: sek(4_000), max: null }))).toBeNull();
    const { tripId } = await bookAndAccept(sim, rider, driver);
    await sim.advance(180);
    await driver.heartbeat();
    const cancelled = await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
    expect(cancelled.body["cancellation"]?.["fee"]).toEqual(sek(4_000));
  });

  it("a booked ride that kept such a rule: its page answers, and the cancel is free", async () => {
    await fresh();
    await liveFromBefore("rider_app_config", (document) => void (document["cancelFees"]["reservation"]["economy"] = { freeMin: 600, type: "fixed", value: 3_500, min: eur(1_000), max: null }));
    const scheduledAt = new Date(sim.clock.now.getTime() + 5 * 3_600_000).toISOString();
    const quote = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt })).body["quotes"][0];
    const made = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt, paymentMethod: "cash" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const booked = { tripId: String(made.body["tripId"]) };
    await sim.advance(600); // past the first minutes after booking
    const page = await rider.get(`/trips/${booked.tripId}`);
    expect([page.status, page.body["terms"]?.["cancelRule"] ?? null]).toEqual([200, null]);
    const cancelled = await rider.command(booked.tripId, "cancel", { reasonCode: "plans_changed" });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body["cancellation"]?.["fee"]?.["amountMinor"] ?? 0).toBe(0);
  });

  it.each(["perKm", "perMin", "maxPerRide"])("pickup pay with its %s in another currency is not paid as the same number", async (wrong) => {
    await fresh();
    const money = (field: string, amountMinor: number) => ({ amountMinor, currency: field === wrong ? "EUR" : "SEK" });
    await liveFromBefore("driver_app_config", (document) => {
      document["pickupPay"]["offers"] = { radar: true, exclusive: true, exclusiveReservation: true, assigned: true, nextTrip: true };
      document["pickupPay"]["byCategory"]["economy"] = { enabled: true, maxPerRide: money("maxPerRide", 5_000), ranges: [{ fromKm: 0, toKm: null, perKm: money("perKm", 100_000), perMin: money("perMin", 1_000) }], riderFee: { live: null, reservation: null } };
    });
    // The automatic offer, then a hand-made one.
    const first = await rider.book();
    await sim.tick();
    const offer = (await driver.offerFor(first.tripId))!;
    expect(offer["pickupPay"]?.["amountMinor"] ?? 0).toBe(0);
    expect((await driver.accept(offer)).status).toBe(200);
    await drive(driver, first.tripId, "in_trip");
    await driver.moveTo(PLACES.medborgar);
    await sim.advance(600);
    await driver.heartbeat();
    expect((await driver.command(first.tripId, "complete", {})).status).toBe(200);
    expect(await entries(first.tripId)).toEqual([]);
  });

  it("a hand-made offer does not pay it either; in the zone's currency it is paid as before", async () => {
    const rate = (currency: string) => (document: Json) => {
      document["pickupPay"]["offers"] = { radar: true, exclusive: true, exclusiveReservation: true, assigned: true, nextTrip: true };
      document["pickupPay"]["byCategory"]["economy"] = { enabled: true, maxPerRide: { amountMinor: 5_000, currency }, ranges: [{ fromKm: 0, toKm: null, perKm: { amountMinor: 100_000, currency }, perMin: { amountMinor: 1_000, currency } }], riderFee: { live: null, reservation: null } };
    };
    const paid: unknown[] = [];
    for (const currency of ["EUR", "SEK"]) {
      await fresh();
      if (currency === "EUR") await liveFromBefore("driver_app_config", rate(currency));
      else expect(await setUp("driver_app_config", rate(currency))).toBeNull();
      const { tripId } = await rider.book();
      const trip = (await owner.get(`/admin/trips/${tripId}`)).body;
      const sent = await owner.tripCommand(tripId, "assign", { expectedVersion: (trip["trip"] ?? trip)["version"], driverId: (await driver.get("/driver/profile")).body["driverId"] });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      paid.push((await sim.db.selectFrom("offers").select("pickup_pay_minor").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).pickup_pay_minor);
    }
    expect(paid.map(Number)).toEqual([0, 5_000]);
  });

  it.each([["defaultLimit", 50_000], ["hardMax", 50_000]])("a staff bonus limit (%s) in another currency is not read as the same number: the country's default counts", async (field, amount) => {
    await fresh();
    await liveFromBefore("country_rules", (document) => void (document["driverBonus"] = { defaultLimit: sek(60_000), hardMax: sek(60_000), [field]: eur(60_000) }));
    const row = await sim.db.selectFrom("config_live").select("document").where("doc", "=", "driver_app_config").where("zone_id", "=", Z).executeTakeFirstOrThrow();
    await sim.db.updateTable("config_live").set({ document: JSON.stringify({ ...(row.document as Json), driverBonus: { defaultLimit: sek(field === "hardMax" ? 200_000 : 60_000), hardMax: sek(200_000), [field]: eur(60_000) } }) }).where("doc", "=", "driver_app_config").where("zone_id", "=", Z).execute();
    const { tripId } = await rider.book();
    const trip = (await owner.get(`/admin/trips/${tripId}`)).body;
    const assign = async (amountMinor: number) => owner.tripCommand(tripId, "assign", { expectedVersion: (trip["trip"] ?? trip)["version"], driverId: (await driver.get("/driver/profile")).body["driverId"], driverBonus: sek(amountMinor) });
    // defaultLimit missing = 200 kr; hardMax missing = 1,000 kr.
    const over = await assign(field === "hardMax" ? 110_000 : amount);
    expect([over.status, over.body["reason"]]).toEqual([400, "bonus_over_limit"]);
    const inside = await assign(field === "hardMax" ? 90_000 : 20_000);
    expect(inside.status, JSON.stringify(inside.body)).toBe(200);
  });

  it("the limit of what a driver may owe, in another currency: the country's default counts, so a driver over it gets no pay-in-car offer", async () => {
    await fresh();
    const tnd = (amountMinor: number) => ({ amountMinor, currency: "TND" });
    const driverId = String((await driver.get("/driver/profile")).body["driverId"]);
    const limit = async (max: Json) => {
      const document = JSON.stringify({ country: "TN", currency: "TND", driverOwesLimit: { enabled: true, max } });
      await sim.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-TN", version: 1, document, published_at: sim.clock.now, published_by: null })
        .onConflict((oc) => oc.columns(["doc", "zone_id"]).doUpdateSet({ document })).execute();
    };
    const owes = async (amountMinor: number) => {
      await sim.db.deleteFrom("earnings_entries").where("entry_id", "=", "ern_owes_currency").execute();
      await sim.db.insertInto("earnings_entries").values({ entry_id: "ern_owes_currency", driver_id: driverId, trip_id: null, kind: "adjustment", currency: "TND", amount_minor: -amountMinor, at: sim.clock.now }).execute();
    };
    const offered = async () => {
      await fresh();
      const { tripId } = await rider.book();
      // From here the zone follows Tunisia's rules; the contract's default there is 150 DT.
      await sim.db.updateTable("zones").set({ country: "TN" }).where("zone_id", "=", Z).execute();
      await sim.tick();
      const offer = await driver.offerFor(tripId);
      await sim.db.updateTable("zones").set({ country: "SE" }).where("zone_id", "=", Z).execute();
      return offer != null;
    };
    try {
      const seen: Record<string, boolean> = {};
      await limit(eur(10_000));
      await owes(500_000);
      seen["500 DT owed, limit in another currency"] = await offered();
      await owes(149_999);
      seen["below the default, limit in another currency"] = await offered();
      await limit(tnd(100_000));
      seen["over the country's own limit"] = await offered();
      expect(seen).toEqual({ "500 DT owed, limit in another currency": false, "below the default, limit in another currency": true, "over the country's own limit": false });
    } finally {
      await sim.db.updateTable("zones").set({ country: "SE" }).where("zone_id", "=", Z).execute();
      await sim.db.deleteFrom("earnings_entries").where("entry_id", "=", "ern_owes_currency").execute();
      await sim.db.deleteFrom("config_live").where("zone_id", "=", "standard-TN").execute();
    }
  });

  it("a far pickup fee, tip buttons and raise steps in another currency cannot be set up any more", async () => {
    await fresh();
    const stored = async () => JSON.stringify(await sim.db.selectFrom("config_live").select("version").where("zone_id", "=", Z).orderBy("doc").execute());
    const before = await stored();
    expect(await setUp("driver_app_config", (document) => void ((document["waiting"] ??= {})["farPickup"] = { on: true, km: 0.5, freeWaitMin: null, noShowAfterMin: null, perMin: null, noShowFee: eur(12_300) }))).toBe("400 invalid_document");
    expect(await setUp("country_rules", (document) => void (document["tips"] = [{ amount: eur(700), enabled: true }]))).toBe("400 invalid_document");
    expect(await stored()).toBe(before);
  });
});
