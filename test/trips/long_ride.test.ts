import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { LINE_TYPES } from "../../src/finance/invoices.js";
import { creditWallet } from "../../src/riders/wallet.js";
import { priceFare } from "../../src/rules/fare.js";
import { pricingOf } from "../../src/trips/ride/settings.js";
import * as longRide from "../../src/trips/longRide.js";
import { cardFake } from "../payments/cardFake.js";
import { drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * v0.18.236 (contract.json#longRide, plan job 21): the wiring, whole rides over the HTTP API with the Stripe fake. The
 * check itself is called with the way left a live map answer would give (`check`); the ride is planned at 18 minutes.
 */
const F = cardFake();
const PLAN = 18; // minutes
const MID = 30; // minutes on board at the end that cost more than agreed and less than the limit
const FAR = { address: "Bromma", lat: 59.3544, lng: 17.9415 };
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;

const row = (tripId: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const publish = (longRideDoc: Json | undefined) => sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, drivingLimits: { maxHoursPerDay: 0 }, ...(longRideDoc ? { longRide: longRideDoc } : {}) }));
const on = { mode: "on" };
async function start(pay: "cash" | "card" = "cash"): Promise<{ tripId: string; agreed: number }> {
  await sim.db.deleteFrom("earnings_entries").where("driver_id", "=", driver.id).execute(); // he never owes too much for a cash ride
  await driver.goOnline(PLACES.nearSergels);
  await driver.moveTo(PLACES.nearSergels);
  const quote = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0] as Json;
  const booked = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", ...(pay === "card" ? { paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` } : { paymentMethod: "cash" }) });
  expect(booked.status, JSON.stringify(booked.body)).toBe(201);
  const tripId = booked.body["tripId"] as string;
  await sim.tick();
  const offer = await driver.offerFor(tripId);
  expect(offer, "setup: the driver gets the offer").toBeTruthy();
  expect((await driver.accept(offer!)).status).toBe(200);
  await drive(driver, tripId, "in_trip");
  // The booked route came from the map (a straight-line estimate is no plan).
  await sim.db.updateTable("trips").set({ route_polyline: "_p~iF~ps|U_ulLnnqC" }).where("trip_id", "=", tripId).execute();
  return { tripId, agreed: Number((await row(tripId)).fare_minor) };
}
/** One check `minutes` after boarding with `left` minutes to go. */
async function check(tripId: string, minutes: number, left: number, over: Partial<longRide.RouteLeft> = {}) {
  const t = await row(tripId);
  sim.clock.now = new Date(Math.max(sim.clock.now.getTime(), t.boarded_at!.getTime() + minutes * 60_000));
  await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute(); // no trace: only the time decides
  await sim.db.transaction().execute((trx) => longRide.longRideTick(trx, tripId, { distanceMeters: 4000, durationSeconds: left * 60, source: "google", offRoute: false, ...over }, sim.clock.now));
}
const answer = (tripId: string, askId: string, a: "accept" | "continue", key?: string) => rider.post(`/trips/${tripId}/long-ride/answer`, { askId, answer: a }, key);
async function asked(pay: "cash" | "card" = "cash") {
  const t = await start(pay);
  await check(t.tripId, 45, 20);
  const q = (await rider.trip(t.tripId))["longRide"] as Json;
  expect(q, "setup: she is asked").toBeTruthy();
  return { ...t, q, askId: q["askId"] as string, max: q["maxPrice"]["amountMinor"] as number };
}
/** The ride has now lasted exactly `minutes` on board. */
async function onBoard(tripId: string, minutes: number) {
  const t = await row(tripId);
  const end = t.boarded_at!.getTime() + minutes * 60_000;
  if (end > sim.clock.now.getTime()) sim.clock.now = new Date(end);
  else await sim.db.updateTable("trips").set({ boarded_at: new Date(sim.clock.now.getTime() - minutes * 60_000) }).where("trip_id", "=", tripId).execute();
}
async function finish(tripId: string, minutes: number, body: Json = {}) {
  await onBoard(tripId, minutes);
  await driver.moveTo((await row(tripId)).dropoff as never);
  await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute();
  return driver.command(tripId, "complete", body);
}
/** The ride's own price at the planned km and `minutes`, less the planned price. */
async function more(tripId: string, minutes: number) {
  const t = await row(tripId);
  const doc = await pricingOf(sim.db, t);
  const at = (m: number) => priceFare(doc, { categoryId: t.category_id, km: t.distance_meters! / 1000, minutes: m, kind: t.kind, surgeMultiplier: Number(t.surge_multiplier) });
  const [a, b] = [at(PLAN), at(minutes)];
  return { total: b.total.amountMinor - a.total.amountMinor, driver: b.driverEarnings.amountMinor - a.driverEarnings.amountMinor };
}
const delayOf = (lines: unknown) => (lines as Json[]).filter((l) => l["code"] === "delay").map((l) => Number(l["amount"]["amountMinor"]));
const pushes = async (tripId: string) => (await sim.db.selectFrom("notifications").select(["data", "kind"]).where("trip_id", "=", tripId).where("audience", "=", "rider").execute()).filter((n) => (n.data as Json | null)?.["moment"] === "long_ride");

/** Mode on needs the country's VAT rule for the line (config/longRideGuard.ts). */
const vatRules = async (types: readonly string[] = LINE_TYPES) => {
  const { country: _c, version, updatedAt: _u, ...values } = (await owner.get("/admin/invoice-settings/SE")).body as Json;
  void _c; void _u;
  return owner.send("PUT", "/admin/invoice-settings/SE", { ...values, lineRules: Object.fromEntries(types.map((t) => [t, { rule: "country_rate" }])), vatRatePct: 6, invoiceRetentionYears: 7, platformRetentionYears: 10, expectedVersion: version, reason: "Accountant's answer" });
};

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: PLAN * 60 });
  sim = await Sim.start({ osrmUrl: osrm.url, stripe: F.api });
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
  expect((await vatRules()).status).toBe(200);
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
});
beforeEach(async () => {
  F.reset();
  await publish(on);
});
afterEach(async () => {
  await sim.db.updateTable("riders").set({ status: "active" }).where("rider_id", "=", rider.id).execute();
  for (const t of await sim.db.selectFrom("trips").select("trip_id").where("ended_at", "is", null).execute())
    await owner.post(`/admin/trips/${t.trip_id}/cancel`, { reasonCode: "admin_other", note: "test", expectedVersion: (await owner.trip(t.trip_id))["version"] });
  await cardSweep(sim.db, sim.clock.now);
  osrm.set({ distance: 8000, duration: PLAN * 60 });
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
  await osrm.close();
});

describe("the setting", () => {
  it("nothing stored = off with the owner's numbers; a wrong value = off; more than 50 percent counts as 50", () => {
    expect(longRide.longRideSettingsOf({})).toEqual({ mode: "off", extraMinutes: 35, extraKm: 10, extraPercent: null, minDelayMinutes: 10, maxRaisePercent: 50, reminderMinutes: 3 });
    expect(longRide.longRideSettingsOf({ longRide: { mode: "on", extraMinutes: 0 } }).mode).toBe("off");
    expect(longRide.longRideSettingsOf({ longRide: { mode: "ON" } }).mode).toBe("off");
    expect(longRide.longRideSettingsOf({ longRide: { mode: "on", extraKm: null, maxRaisePercent: 80 } })).toMatchObject({ mode: "on", extraKm: null, maxRaisePercent: 50 });
    expect(longRide.longRideSettingsOf({ longRide: { mode: "on", reminderMinutes: null } }).mode).toBe("off");
  });

  it("more than 50 percent cannot be saved, an older admin's save keeps it, and no app gets it", async () => {
    const draft = (await owner.get("/admin/config/driver_app_config?zoneId=Z001")).body;
    const put = (document: Json, expectedVersion: number) => owner.put("/admin/config/driver_app_config", { expectedVersion, zoneId: "Z001", document });
    const bad = await put({ ...draft["document"], longRide: { mode: "on", maxRaisePercent: 51 } }, draft["version"]);
    expect([bad.status, bad.body["reason"]]).toEqual([400, "invalid_document"]);
    const { longRide: _l, ...older } = draft["document"] as Json;
    void _l;
    const saved = await put(older, draft["version"]);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body["document"]["longRide"]).toEqual(on);
    const served = await driver.get("/driver/config");
    expect(served.status).toBe(200);
    expect(served.body).not.toHaveProperty("longRide");
  });
});

describe("off and measure", () => {
  it("off: nothing is written, however long the ride", async () => {
    await publish({ mode: "off" });
    const { tripId } = await start();
    await check(tripId, 120, 60, { offRoute: true });
    expect(await row(tripId)).toMatchObject({ long_ride: null, left_route_at: null });
  });

  it("measure: counted once for the admin; no push, no event, nothing in any view, no answer possible, the old price", async () => {
    await publish({ mode: "measure" });
    const { tripId, agreed } = await start();
    const events = () => sim.db.selectFrom("trip_events").select("event_id").where("trip_id", "=", tripId).execute().then((r) => r.length);
    const before = await events();
    await check(tripId, 45, 20);
    await check(tripId, 60, 20);
    expect(await events()).toBe(before);
    expect(await pushes(tripId)).toEqual([]);
    for (const who of [rider, driver, owner]) expect(await who.trip(tripId)).not.toHaveProperty("longRide");
    const list = await owner.get("/admin/long-rides?mode=measure");
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const mine = (list.body["items"] as Json[]).filter((r) => r["tripId"] === tripId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ mode: "measure", reasons: ["minutes"], extraMinutes: 47, driverLeftRoute: false, agreedPrice: { amountMinor: agreed, currency: "SEK" } });
    expect(mine[0]).not.toHaveProperty("state");
    expect(mine[0]).not.toHaveProperty("extraKm");
    const askId = ((await row(tripId)).long_ride as Json)["askId"] as string;
    expect((await answer(tripId, askId, "accept")).body["reason"]).toBe("long_ride_not_open");
    // Switched on during the ride: still at most one per ride.
    await publish(on);
    await check(tripId, 70, 20);
    expect(await rider.trip(tripId)).not.toHaveProperty("longRide");
    expect((await finish(tripId, 90)).status).toBe(200);
    expect(Number((await row(tripId)).fare_minor)).toBe(agreed);
  });
});

describe("when she is asked", () => {
  it("exactly 35 minutes longer: no; one second more: yes, once, with one push and one reminder", async () => {
    const { tripId, agreed } = await start();
    await check(tripId, 43, 10);
    expect(await rider.trip(tripId)).not.toHaveProperty("longRide");
    const version = (await rider.trip(tripId))["version"];
    await check(tripId, 43, 10 + 1 / 60);
    const seen = await rider.trip(tripId);
    expect(seen["version"], "no new version").toBe(version);
    const q = seen["longRide"] as Json;
    expect(Object.keys(q).sort()).toEqual(["agreedPrice", "askId", "askedAt", "maxPrice", "reasons", "state"]);
    expect(q).toMatchObject({ state: "open", agreedPrice: { amountMinor: agreed, currency: "SEK" } });
    expect(q["maxPrice"]["amountMinor"]).toBe(Math.min(agreed + (await more(tripId, 43 + 10 + 1 / 60)).total, Math.floor(agreed * 1.5)));
    expect(await driver.trip(tripId), "nothing for the driver").not.toHaveProperty("longRide");
    expect((await owner.trip(tripId))["longRide"]).toMatchObject({ reasons: ["minutes"], driverLeftRoute: false });
    expect(await pushes(tripId)).toHaveLength(1);
    await check(tripId, 44, 30);
    expect(((await rider.trip(tripId))["longRide"] as Json)["askId"]).toBe(q["askId"]);
    expect(await pushes(tripId)).toHaveLength(1);
    sim.clock.now = new Date(sim.clock.now.getTime() + 3 * 60_000 + 1000);
    await sim.tick();
    expect(await pushes(tripId)).toHaveLength(2);
    sim.clock.now = new Date(sim.clock.now.getTime() + 10 * 60_000);
    await sim.tick();
    expect(await pushes(tripId), "one reminder only").toHaveLength(2);
  });

  it("the km count on their own, from the car's trace", async () => {
    const { tripId } = await start();
    const t = await row(tripId);
    const at = (km: number) => ({ lat: 59.33 + km / 111.195, lng: 18.06 });
    await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute();
    for (let i = 0; i <= 140; i++) await sim.db.insertInto("trip_locations").values({ trip_id: tripId, driver_id: driver.id, ...at(i / 10), accuracy: 5, speed_mps: 20, heading: 0, measured_at: new Date(t.boarded_at!.getTime() + i * 5000) } as never).execute();
    sim.clock.now = new Date(t.boarded_at!.getTime() + 12 * 60_000);
    const tick = (meters: number) => sim.db.transaction().execute((trx) => longRide.longRideTick(trx, tripId, { distanceMeters: meters, durationSeconds: 300, source: "google", offRoute: false }, sim.clock.now));
    await tick(3500); // 14 + 3.5 - 8 = 9.5 km
    expect((await row(tripId)).long_ride).toBeNull();
    await tick(4500); // 10.5 km
    expect((await row(tripId)).long_ride).toMatchObject({ state: "open", reasons: ["km"] });
    const titles = async () => (await sim.db.selectFrom("notifications").select("data").where("trip_id", "=", tripId).where("audience", "=", "rider").execute()).map((n) => n.data as Json).filter((d) => d["moment"] === "long_ride").map((d) => d["texts"]["title"]["en"]);
    expect(await titles(), "the words about the way").toEqual(["Your ride is longer than expected"]);
  });

  it("not asked: only an estimate, off the route, a plan that was an estimate, booked ahead, a change that waits, a blocked rider", async () => {
    const { tripId } = await start();
    const none = async (why: string) => expect((await row(tripId)).long_ride, why).toBeNull();
    await check(tripId, 60, 20, { source: "estimate" });
    await none("an estimate");
    await check(tripId, 60, 20, { offRoute: true });
    await none("off the route: the way left is not known");
    expect((await row(tripId)).left_route_at, "but it is written down for the admin").not.toBeNull();
    const change = async (set: Record<string, unknown>, back: Record<string, unknown>, why: string) => {
      await sim.db.updateTable("trips").set(set as never).where("trip_id", "=", tripId).execute();
      await check(tripId, 60, 20);
      await none(why);
      await sim.db.updateTable("trips").set(back as never).where("trip_id", "=", tripId).execute();
    };
    await change({ route_polyline: null }, { route_polyline: "_p~iF~ps|U_ulLnnqC" }, "the plan was an estimate");
    await change({ kind: "scheduled" }, { kind: "live" }, "booked ahead");
    await change({ route_change: JSON.stringify({ status: "pending", answerBy: "2099-01-01T00:00:00Z" }) }, { route_change: null }, "a change waits for the driver");
    await sim.db.updateTable("riders").set({ status: "suspended" }).where("rider_id", "=", rider.id).execute();
    await check(tripId, 60, 20);
    await none("a blocked rider cannot answer");
    await sim.db.updateTable("riders").set({ status: "active" }).where("rider_id", "=", rider.id).execute();
    await check(tripId, 60, 20);
    expect((await row(tripId)).long_ride, "and now yes").toMatchObject({ state: "open" });
    expect((await owner.trip(tripId))["longRide"]["driverLeftRoute"]).toBe(true);
  });

  it("time she let the car wait at a stop is not counted", async () => {
    const { tripId } = await start();
    const t = await row(tripId);
    const plus = (m: number) => new Date(t.boarded_at!.getTime() + m * 60_000).toISOString();
    await sim.db.updateTable("trips").set({ stops: JSON.stringify([{ ...PLACES.odenplan, address: "Odenplan" }]), stop_visits: JSON.stringify([{ stopIndex: 0, arrivedAt: plus(5), leftAt: plus(35) }]) }).where("trip_id", "=", tripId).execute();
    await check(tripId, 60, 20); // 80 - 30 - 18 = 32
    expect((await row(tripId)).long_ride).toBeNull();
    await check(tripId, 64, 20); // 36
    expect((await row(tripId)).long_ride).not.toBeNull();
  });

  it("a car type of the zone's list is never asked, in any country", async () => {
    const { tripId } = await start();
    const category = (await row(tripId)).category_id;
    const list = (neverCategories: string[]) => sql`UPDATE config_live SET document = jsonb_set(document, '{longRide}', ${JSON.stringify({ mode: "on", neverCategories })}::jsonb) WHERE doc = 'driver_app_config' AND zone_id = 'Z001'`.execute(sim.db);
    await list([category]);
    await check(tripId, 60, 20);
    expect((await row(tripId)).long_ride).toBeNull();
    await list([]);
    await check(tripId, 60, 20);
    expect((await row(tripId)).long_ride).not.toBeNull();
  });

  it("the driver gets the line too, without the reasons, and the lines add up to the total", async () => {
    const { tripId, askId } = await asked();
    expect((await answer(tripId, askId, "accept")).status).toBe(200);
    const done = await finish(tripId, MID + 20);
    expect(done.status).toBe(200);
    const extra = delayOf((await row(tripId)).fare_lines);
    expect(extra[0]).toBeGreaterThan(0);
    const sum = (lines: Json[]) => lines.filter((l) => !["pickup_pay", "driver_bonus"].includes(l["code"])).reduce((s, l) => s + Number(l["amount"]["amountMinor"]), 0);
    const details = (await driver.get(`/driver/trips/${tripId}/details`)).body as Json;
    for (const [name, fare, lines] of [["finish", done.body["fare"], done.body["fareLines"]], ["details", details["summary"]["fare"], details["summary"]["lines"]]] as const) {
      expect(delayOf(lines), name).toEqual(extra);
      expect(sum(lines as Json[]), name).toBe(Number(fare["amountMinor"]));
    }
    expect(JSON.stringify([done.body["longRide"], details])).not.toContain("reasons");
  });

  it("France: never a taxi or an airport flat fare", async () => {
    const { tripId } = await start();
    const t = await row(tripId);
    const country = (c: string) => sim.db.updateTable("zones").set({ country: c }).where("zone_id", "=", t.zone_id).execute();
    const label = (await sim.db.selectFrom("categories").select("label").where("category_id", "=", t.category_id).executeTakeFirstOrThrow()).label;
    await country("FR");
    try {
      await sim.db.updateTable("categories").set({ label: "Taxi parisien" }).where("category_id", "=", t.category_id).execute();
      await check(tripId, 60, 20);
      expect((await row(tripId)).long_ride).toBeNull();
      await sim.db.updateTable("categories").set({ label }).where("category_id", "=", t.category_id).execute();
      await check(tripId, 60, 20);
      expect((await row(tripId)).long_ride, "another car type in France is counted").not.toBeNull();
    } finally {
      await country("SE");
      await sim.db.updateTable("categories").set({ label }).where("category_id", "=", t.category_id).execute();
    }
  });
});

describe("the price at the end, paid in the car", () => {
  it("no answer: the old price, and the question is closed", async () => {
    const { tripId, agreed, askId } = await asked();
    expect((await finish(tripId, 90)).status).toBe(200);
    const t = await row(tripId);
    expect([Number(t.fare_minor), Number(t.cash_collected_minor), delayOf(t.fare_lines)]).toEqual([agreed, agreed, []]);
    expect(t.long_ride).toMatchObject({ state: "closed" });
    expect((await answer(tripId, askId, "accept")).body["reason"], "an answer after the end").toBe("long_ride_not_open");
  });

  it("Continue: the old price; the same answer again changes nothing; Accept after it is refused", async () => {
    const { tripId, agreed, askId } = await asked();
    expect((await answer(tripId, askId, "continue")).body["longRide"]).toMatchObject({ state: "continued" });
    expect((await answer(tripId, askId, "continue")).status).toBe(200);
    const no = await answer(tripId, askId, "accept");
    expect([no.status, no.body["reason"]]).toEqual([409, "long_ride_not_open"]);
    expect((await answer(tripId, "lrd_wrong", "continue")).body["reason"]).toBe("long_ride_not_open");
    expect((await finish(tripId, 90)).status).toBe(200);
    expect(Number((await row(tripId)).fare_minor)).toBe(agreed);
  });

  it("Accept, the real price in between: she pays it, as one line; the driver gets his normal share, Movera the rest", async () => {
    const { tripId, agreed, askId, max } = await asked();
    const ok = await answer(tripId, askId, "accept");
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await driver.trip(tripId))["longRide"], "now the driver sees it, without the reasons").toEqual(Object.fromEntries(Object.entries(ok.body["longRide"] as Json).filter(([k]) => k !== "reasons")));
    expect(ok.body["longRide"]["reasons"], "her words follow the reasons").toEqual(["minutes"]);
    const before = await row(tripId);
    const real = await more(tripId, MID);
    expect(real.total, "setup: between").toBeGreaterThan(0);
    expect(agreed + real.total, "setup: between").toBeLessThan(max);
    expect((await finish(tripId, MID)).status).toBe(200);
    const t = await row(tripId);
    expect([Number(t.fare_minor), Number(t.cash_collected_minor), delayOf(t.fare_lines)]).toEqual([agreed + real.total, agreed + real.total, [real.total]]);
    expect(Number(t.driver_earnings_minor)).toBe(Number(before.driver_earnings_minor) + real.driver);
    expect(Number(t.commission_minor)).toBe(Number(before.commission_minor) + real.total - real.driver);
    const receipt = (await rider.get(`/trips/${tripId}/receipt`)).body;
    expect((receipt["fareLines"] as Json[]).reduce((s, l) => s + Number(l["amount"]["amountMinor"]), 0), "the lines add up to the total").toBe(receipt["total"]["amountMinor"]);
    expect((await owner.get("/admin/long-rides?mode=on")).body["items"][0]).toMatchObject({ tripId, state: "accepted", finalPrice: { amountMinor: agreed + real.total } });
  });

  it("Accept, a much longer ride: never above the accepted price; Accept, a shorter one: never below the agreed price", async () => {
    const long = await asked();
    await answer(long.tripId, long.askId, "accept");
    const before = await row(long.tripId);
    expect((await finish(long.tripId, 120)).status).toBe(200);
    const t = await row(long.tripId);
    expect(Number(t.fare_minor)).toBe(long.max);
    const real = await more(long.tripId, 120);
    expect(Number(t.driver_earnings_minor)).toBe(Number(before.driver_earnings_minor) + Math.round((real.driver * (long.max - long.agreed)) / real.total));
    const short = await asked();
    await answer(short.tripId, short.askId, "accept");
    expect((await finish(short.tripId, 5)).status).toBe(200);
    expect(Number((await row(short.tripId)).fare_minor)).toBe(short.agreed);
  });

  it("the ceiling is 50 percent of the agreed price, also when the way is far longer", async () => {
    const { tripId, agreed } = await start();
    await check(tripId, 120, 60);
    expect(((await row(tripId)).long_ride as Json)["maxMinor"]).toBe(Math.floor(agreed * 1.5));
  });

  it("the wallet pays its part first and the driver collects the rest of the new price", async () => {
    await sim.db.transaction().execute((trx) => creditWallet(trx, rider.id, { amountMinor: 3_000, currency: "SEK" }, null, sim.clock.now, "adjustment"));
    const { tripId, agreed, askId } = await asked();
    await answer(tripId, askId, "accept");
    const real = await more(tripId, MID);
    await finish(tripId, MID);
    const t = await row(tripId);
    expect([Number(t.wallet_applied_minor), Number(t.cash_collected_minor)]).toEqual([3_000, agreed + real.total - 3_000]);
  });

  it("the discount stays the same amount and the driver gets it once", async () => {
    const { tripId, agreed, askId } = await asked();
    const line = { code: "discount", amount: { amountMinor: -1_000, currency: "SEK" }, paidBy: "movera" };
    await sim.db.updateTable("trips").set({ fare_lines: JSON.stringify([...((await row(tripId)).fare_lines as Json[]), line]), movera_credit_minor: 1_000 }).where("trip_id", "=", tripId).execute();
    await answer(tripId, askId, "accept");
    const real = await more(tripId, MID);
    await finish(tripId, MID);
    const t = await row(tripId);
    expect([Number(t.fare_minor), Number(t.cash_collected_minor), Number(t.movera_credit_minor)]).toEqual([agreed + real.total, agreed + real.total - 1_000, 1_000]);
  });

  it("she ends the ride: the driven part, never above the agreed price; also after an Accept", async () => {
    const a = await asked();
    expect((await rider.command(a.tripId, "end-early", {})).status).toBe(200);
    let t = await row(a.tripId);
    expect(t.long_ride).toMatchObject({ state: "ended" });
    expect(Number(t.fare_minor)).toBeLessThanOrEqual(a.agreed);
    const b = await asked();
    await answer(b.tripId, b.askId, "accept");
    expect((await rider.command(b.tripId, "end-early", {})).status).toBe(200);
    t = await row(b.tripId);
    expect(Number(t.fare_minor)).toBeLessThanOrEqual(b.agreed);
    expect(delayOf(t.fare_lines)).toEqual([]);
  });
});

describe("at the same moment", () => {
  it("Accept and Continue in the same second: exactly one counts", async () => {
    const { tripId, askId } = await asked();
    const both = await Promise.all([answer(tripId, askId, "accept"), answer(tripId, askId, "continue")]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const won = both.find((r) => r.status === 200)!.body["longRide"]["state"];
    expect((await row(tripId)).long_ride).toMatchObject({ state: won });
  });

  it("two Accepts on a card ride: one extra hold, both answers good", async () => {
    const { tripId, askId } = await asked("card");
    const both = await Promise.all([answer(tripId, askId, "accept"), answer(tripId, askId, "accept")]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    const held = await sim.db.selectFrom("trip_card_holds").selectAll().where("trip_id", "=", tripId).where("status", "=", "held").execute();
    expect(held).toHaveLength(1);
    expect(F.holds.filter((h) => h.metadata["purpose"] === "ride_fare_extra" && h.status === "requires_capture").map((h) => h.id)).toEqual([held[0]!.payment_intent_id]);
  });

  it("Accept and the end of the ride: the price is the old one or the accepted one, never half", async () => {
    const { tripId, askId, agreed } = await asked("card");
    await driver.moveTo(PLACES.medborgar);
    await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute();
    await onBoard(tripId, MID);
    const real = await more(tripId, MID);
    const [a, done] = await Promise.all([answer(tripId, askId, "accept"), driver.command(tripId, "complete")]);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const t = await row(tripId);
    if (a.status === 200) expect([(t.long_ride as Json)["state"], Number(t.fare_minor)]).toEqual(["accepted", agreed + real.total]);
    else {
      expect([a.body["reason"], (t.long_ride as Json)["state"], Number(t.fare_minor)]).toEqual(["long_ride_not_open", "closed", agreed]);
      expect(F.holds.filter((h) => h.metadata["purpose"] === "ride_fare_extra" && h.status === "requires_capture"), "her extra hold is given back").toEqual([]);
    }
    await cardSweep(sim.db, sim.clock.now);
    expect(F.totalPaid()).toBe(Number(t.fare_minor));
  });

  it("a price the driver was shown before the Accept is not used: he gets a new one", async () => {
    const { tripId, askId, agreed } = await asked();
    await driver.moveTo(PLACES.medborgar);
    await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute();
    const shown = (await driver.get(`/driver/trips/${tripId}/complete-preview`)).body;
    expect(shown["total"]["amountMinor"]).toBe(agreed);
    await answer(tripId, askId, "accept");
    const stale = await driver.command(tripId, "complete", { previewId: shown["previewId"], cashCollected: shown["cashDue"] });
    expect([stale.status, stale.body["reason"]], JSON.stringify(stale.body)).toEqual([409, "price_changed"]);
    const fresh = (await driver.get(`/driver/trips/${tripId}/complete-preview`)).body;
    expect(delayOf(fresh["fareLines"])).toEqual([fresh["total"]["amountMinor"] - agreed]);
    expect((await driver.command(tripId, "complete", { previewId: fresh["previewId"], cashCollected: fresh["cashDue"] })).status).toBe(200);
    expect(Number((await row(tripId)).fare_minor)).toBe(fresh["total"]["amountMinor"]);
  });
});

describe("card rides", () => {
  it("Accept holds what the ride's holds do not cover; the end takes the real price and gives the rest back", async () => {
    const { tripId, agreed, askId, max } = await asked("card");
    const first = Math.ceil(agreed * 1.2);
    expect((await answer(tripId, askId, "accept")).status).toBe(200);
    expect(Number(F.ops("hold").at(-1)!["amountMinor"])).toBe(Math.ceil(max * 1.2) - first);
    const real = await more(tripId, MID);
    expect((await finish(tripId, MID)).status).toBe(200);
    await cardSweep(sim.db, sim.clock.now);
    expect(F.totalPaid()).toBe(agreed + real.total);
    expect((await row(tripId)).card_state).toBe("captured");
  });

  it("the bank refuses: 402, declined for good, the old price, nothing held", async () => {
    const { tripId, agreed, askId } = await asked("card");
    F.state.declineHold = true;
    const no = await answer(tripId, askId, "accept");
    expect([no.status, no.body["reason"]], JSON.stringify(no.body)).toEqual([402, "payment_declined"]);
    F.state.declineHold = false;
    expect((await rider.trip(tripId))["longRide"]).toMatchObject({ state: "declined" });
    expect((await answer(tripId, askId, "accept")).body["reason"]).toBe("long_ride_not_open");
    await finish(tripId, 90);
    await cardSweep(sim.db, sim.clock.now);
    expect(F.totalPaid()).toBe(agreed);
  });

  it("the bank asks for a check: the same, and the hold is released", async () => {
    const { tripId, askId } = await asked("card");
    F.state.holdStatus = "requires_action";
    const no = await answer(tripId, askId, "accept");
    F.state.holdStatus = "requires_capture";
    expect([no.status, no.body["reason"]]).toEqual([402, "payment_declined"]);
    expect(F.holds.filter((h) => h.metadata["purpose"] === "ride_fare_extra" && h.metadata["tripId"] === tripId).map((h) => h.status)).toEqual(["canceled"]);
  });

  it("a restart after the hold and before the answer was stored: the same hold is used; one given back gets a new one", async () => {
    const { tripId, askId } = await asked("card");
    const { prepareLongRideHold } = await import("../../src/payments/longRideHold.js");
    const lost = (await prepareLongRideHold(sim.db, rider.id, tripId, { askId, answer: "accept" }, sim.clock.now))!;
    sim.clock.now = new Date(sim.clock.now.getTime() + 60_000);
    expect((await answer(tripId, askId, "accept")).status).toBe(200);
    expect((await sim.db.selectFrom("trip_card_holds").select("payment_intent_id").where("trip_id", "=", tripId).execute()).map((h) => h.payment_intent_id)).toEqual([lost.intentId]);

    await finish(tripId, MID);
    const b = await asked("card");
    const gone = (await prepareLongRideHold(sim.db, rider.id, b.tripId, { askId: b.askId, answer: "accept" }, sim.clock.now))!;
    await F.card.cancel(gone.intentId);
    sim.clock.now = new Date(sim.clock.now.getTime() + 60_000);
    expect((await answer(b.tripId, b.askId, "accept")).status).toBe(200);
    const held = (await sim.db.selectFrom("trip_card_holds").select("payment_intent_id").where("trip_id", "=", b.tripId).execute()).map((h) => h.payment_intent_id);
    expect(held).toHaveLength(1);
    expect(held[0]).not.toBe(gone.intentId);
    expect(F.holds.find((h) => h.id === held[0])!.status).toBe("requires_capture");
  });
});

describe("a route change", () => {
  async function change(tripId: string, to: Json = FAR): Promise<number> {
    osrm.set({ distance: 16_000, duration: 36 * 60 });
    const v = (await rider.trip(tripId))["version"];
    const quote = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: v, dropoff: to, stops: [] });
    expect(quote.status, JSON.stringify(quote.body)).toBeLessThan(300);
    const sent = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, routeQuoteId: quote.body["routeQuoteId"] });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const pending = (await driver.trip(tripId))["routeChange"];
    if (pending["status"] === "pending") expect((await driver.command(tripId, "route-change/accept", { changeId: pending["changeId"] })).status).toBe(200);
    return Number(quote.body["difference"]["amountMinor"]);
  }

  it("while the question is open: it is closed and the new route's price is the agreed one", async () => {
    const { tripId, askId } = await asked();
    await change(tripId);
    expect((await rider.trip(tripId))["longRide"]).toMatchObject({ state: "closed" });
    expect((await answer(tripId, askId, "accept")).body["reason"]).toBe("long_ride_not_open");
  });

  /** The new price of the ride's own plan with `more` minutes on top. */
  async function dearer(tripId: string, more: number) {
    const t = await row(tripId);
    const doc = await pricingOf(sim.db, t);
    const at = (m: number) => priceFare(doc, { categoryId: t.category_id, km: t.distance_meters! / 1000, minutes: m, kind: t.kind, surgeMultiplier: Number(t.surge_multiplier) }).total.amountMinor;
    return at(t.duration_seconds! / 60 + more) - at(t.duration_seconds! / 60);
  }

  it("a normal drive after it: no question, whatever was driven before; a delay after it: one question, and only that delay costs", async () => {
    const { tripId } = await start();
    await onBoard(tripId, 40);
    await change(tripId); // the new plan is 36 minutes from the pickup; 40 are gone already and 35 are left
    await check(tripId, 40, 35);
    expect((await row(tripId)).long_ride_plan).toMatchObject({ seconds: 75 * 60 });
    await check(tripId, 74, 2);
    expect((await row(tripId)).long_ride, "75 minutes were known at the change").toBeNull();
    await check(tripId, 74, 37); // a jam: 111 minutes in all, 36 longer
    await check(tripId, 75, 38);
    const q = (await rider.trip(tripId))["longRide"] as Json;
    expect(q).toMatchObject({ state: "open", reasons: ["minutes"] });
    expect(await pushes(tripId)).toHaveLength(1);
    const agreed = Number((await row(tripId)).fare_minor);
    const max = Math.min(agreed + (await dearer(tripId, 36)), Math.floor(agreed * 1.5));
    expect(q["maxPrice"]["amountMinor"]).toBe(max);
    expect((await answer(tripId, q["askId"] as string, "accept")).status).toBe(200);
    const extra = await dearer(tripId, 5);
    expect((await finish(tripId, 80)).status).toBe(200);
    expect(extra).toBeGreaterThan(0);
    expect(delayOf((await row(tripId)).fare_lines)).toEqual([extra]);
  });

  it("4 km towards the old address, then the change and a normal drive: no question, no extra", async () => {
    await publish({ mode: "on", extraKm: 5 });
    const { tripId } = await start();
    const t = await row(tripId);
    const trace = async (from: number, to: number, second: number) => {
      for (let i = from; i <= to; i++) await sim.db.insertInto("trip_locations").values({ trip_id: tripId, driver_id: driver.id, lat: 59.33 + (i / 10) / 111.195, lng: 18.06, accuracy: 5, speed_mps: 20, heading: 0, measured_at: new Date(t.boarded_at!.getTime() + (second + i - from) * 5000) } as never).execute();
    };
    const tick = (meters: number, seconds: number) => sim.db.transaction().execute((trx) => longRide.longRideTick(trx, tripId, { distanceMeters: meters, durationSeconds: seconds, source: "google", offRoute: false }, sim.clock.now));
    await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute();
    await trace(0, 40, 0);
    sim.clock.now = new Date(t.boarded_at!.getTime() + 5 * 60_000);
    await change(tripId); // 16 km from the pickup; from the car it is 4 km back and 16 on
    await tick(20_000, 40 * 60);
    expect(Math.abs(Number(((await row(tripId)).long_ride_plan as Json)["meters"]) - 24_000)).toBeLessThan(200);
    await trace(41, 100, 60);
    sim.clock.now = new Date(t.boarded_at!.getTime() + 11 * 60_000);
    await tick(14_000, 34 * 60);
    expect((await row(tripId)).long_ride).toBeNull();
    const agreed = Number((await row(tripId)).fare_minor);
    expect((await finish(tripId, 45)).status).toBe(200);
    expect([Number((await row(tripId)).fare_minor), delayOf((await row(tripId)).fare_lines)]).toEqual([agreed, []]);
  });

  it("accepted before it: a normal drive after it costs the new route's price; a new delay costs only the part after it", async () => {
    for (const late of [0, 6]) {
      const { tripId, askId } = await asked();
      expect((await answer(tripId, askId, "accept")).status).toBe(200);
      await change(tripId);
      await check(tripId, 46, 30);
      const agreed = Number((await row(tripId)).fare_minor);
      const extra = await dearer(tripId, late);
      expect((await finish(tripId, 76 + late)).status).toBe(200);
      const t = await row(tripId);
      expect([Number(t.fare_minor), delayOf(t.fare_lines)], `${late} minutes late`).toEqual([agreed + extra, late ? [extra] : []]);
      osrm.set({ distance: 8000, duration: PLAN * 60 });
    }
  });

  it("a second change: the start line waits for a new map answer again, and the ride is measured from there", async () => {
    const { tripId } = await start();
    await onBoard(tripId, 10);
    await change(tripId);
    expect((await row(tripId)).long_ride_plan).toEqual({});
    await check(tripId, 10, 30);
    expect((await row(tripId)).long_ride_plan).toMatchObject({ seconds: 40 * 60 });
    await onBoard(tripId, 20);
    await change(tripId, PLACES.medborgar);
    expect((await row(tripId)).long_ride_plan, "the first line is gone").toEqual({});
    await check(tripId, 20, 60); // 80 minutes in all: 40 more than the first line, but the way she chose now
    expect((await row(tripId)).long_ride_plan).toMatchObject({ seconds: 80 * 60 });
    await check(tripId, 78, 2);
    expect((await row(tripId)).long_ride).toBeNull();
    await check(tripId, 79, 37); // 116: 36 more than the second line
    expect((await row(tripId)).long_ride).toMatchObject({ state: "open", reasons: ["minutes"] });
  });

  it("no map answer since the change: not asked, and nothing extra at the end", async () => {
    const { tripId, askId } = await asked();
    expect((await answer(tripId, askId, "accept")).status).toBe(200);
    await change(tripId);
    const agreed = Number((await row(tripId)).fare_minor);
    expect((await finish(tripId, 120)).status).toBe(200);
    expect([Number((await row(tripId)).fare_minor), delayOf((await row(tripId)).fare_lines)]).toEqual([agreed, []]);
  });

  it("after an Accept: both prices move by the same difference and the card holds cover the new limit", async () => {
    const { tripId, askId, agreed, max } = await asked("card");
    await answer(tripId, askId, "accept");
    const d = await change(tripId);
    expect(d).toBeGreaterThan(0);
    expect((await rider.trip(tripId))["longRide"]).toMatchObject({ state: "accepted", agreedPrice: { amountMinor: agreed + d }, maxPrice: { amountMinor: max + d } });
    const held = Number((await row(tripId)).hold_amount_minor) + (await sim.db.selectFrom("trip_card_holds").select("amount_minor").where("trip_id", "=", tripId).where("status", "=", "held").execute()).reduce((s, h) => s + Number(h.amount_minor), 0);
    expect(held).toBeGreaterThanOrEqual(max + d);
  });
});

describe("streams and rights", () => {
  it("the stored event gives each side its own view", async () => {
    const { tripId, askId } = await asked();
    const { redactProjection } = await import("../../src/realtime/events.js");
    const last = async () => (await sim.db.selectFrom("trip_events").select("projection").where("trip_id", "=", tripId).where("kind", "=", "trip_projection").orderBy("event_id", "desc").limit(1).executeTakeFirstOrThrow()).projection as Json;
    let stored = await last();
    expect(redactProjection(stored, "driver")).not.toHaveProperty("longRide");
    expect(redactProjection(stored, "rider")["longRide"]).toMatchObject({ askId, state: "open", reasons: ["minutes"] });
    expect(redactProjection(stored, "rider")["longRide"]).not.toHaveProperty("driverLeftRoute");
    await answer(tripId, askId, "accept");
    stored = await last();
    expect(redactProjection(stored, "driver")["longRide"]).toMatchObject({ state: "accepted" });
    expect(redactProjection(stored, "driver")["longRide"]).not.toHaveProperty("reasons");
  });

  it("another rider and the driver cannot answer; an admin sees only his own zones", async () => {
    const { tripId, askId } = await asked();
    const other = await sim.rider(1);
    expect((await other.post(`/trips/${tripId}/long-ride/answer`, { askId, answer: "accept" })).status).toBe(404);
    expect((await other.post(`/trips/${tripId}/long-ride/answer`, {})).status, "a wrong body does not tell that the ride exists").toBe(404);
    expect((await driver.post(`/trips/${tripId}/long-ride/answer`, { askId, answer: "accept" })).status).toBe(403);
    const elsewhere = await sim.admin("operations" as never, ["Z999"]).catch(() => null);
    if (elsewhere) expect((await elsewhere.get("/admin/long-rides")).body["total"]).toBe(0);
    const page = await owner.get("/admin/long-rides?limit=1");
    const next = await owner.get(`/admin/long-rides?limit=1&cursor=${page.body["nextCursor"]}`);
    expect(next.body["items"][0]["tripId"]).not.toBe(page.body["items"][0]["tripId"]);
    expect(next.body["total"]).toBe(page.body["total"]);
  });

  it("admin list: from and to both count, on the exact moment; a missing one = no limit; total = all rows", async () => {
    const { tripId } = await asked();
    const due = ((await row(tripId)).long_ride as Json)["askedAt"] as string;
    const ids = async (q: string) => {
      const r = await owner.get(`/admin/long-rides?limit=100${q}`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return { ids: (r.body["items"] as Json[]).map((i) => i["tripId"]), total: r.body["total"] };
    };
    const ms = (d: number) => encodeURIComponent(new Date(Date.parse(due) + d).toISOString());
    expect(await ids(`&from=${ms(0)}&to=${ms(0)}`)).toEqual({ ids: [tripId], total: 1 });
    expect((await ids(`&from=${ms(1)}`)).ids).not.toContain(tripId);
    expect((await ids(`&to=${ms(-1)}`)).ids).not.toContain(tripId);
    const all = await ids("");
    expect(all.ids[0], "newest first").toBe(tripId);
    expect((await owner.get("/admin/long-rides?limit=1")).body["total"]).toBe(all.total);
  });
});

describe("the real ETA tick", () => {
  it("the way left on the live Google route asks her, with no map call of its own", async () => {
    const { tripId } = await start();
    const { etaHandler, TRIP_ETA } = await import("../../src/trips/eta.js");
    const { TimerWorker } = await import("../../src/jobs/timers.js");
    const { EstimateRouter, haversineKm } = await import("../../src/maps/routing.js");
    const { encodePolyline } = await import("../../src/maps/polyline.js");
    let calls = 0;
    const live = new TimerWorker(sim.db, { handlers: { [TRIP_ETA]: etaHandler(new EstimateRouter(), { route: async () => { calls++; throw new Error("no call expected"); } }) }, clock: () => sim.clock.now, logger: { warn: () => undefined, error: () => undefined } });
    const tickWith = async (minutes: number) => {
      const at = await sim.db.selectFrom("driver_locations").selectAll().where("driver_id", "=", driver.id).executeTakeFirstOrThrow();
      const line = encodePolyline([{ lat: Number(at.lat), lng: Number(at.lng) }, PLACES.medborgar]);
      await sim.db.updateTable("trips").set({ eta_route: JSON.stringify({ target: "dropoff", polyline: line, meters: Math.round(haversineKm({ lat: Number(at.lat), lng: Number(at.lng) }, PLACES.medborgar) * 1000), seconds: minutes * 60, at: sim.clock.now.toISOString(), offSince: null, calls: 1 }) }).where("trip_id", "=", tripId).execute();
      await sim.db.updateTable("timers").set({ due_at: sim.clock.now }).where("kind", "=", TRIP_ETA).where("ref_id", "=", tripId).execute();
      await live.runDue();
    };
    await tickWith(PLAN + 20);
    expect((await rider.trip(tripId))["longRide"], "20 minutes longer: not asked").toBeUndefined();
    await tickWith(PLAN + 45);
    expect((await rider.trip(tripId))["longRide"]).toMatchObject({ state: "open" });
    expect(calls).toBe(0);
  });
});

describe("the invoice of a longer ride", () => {
  it("without the country's VAT rule for the line: only the ride that has the line gets no invoice", async () => {
    const plain = await start();
    await finish(plain.tripId, PLAN);
    const { tripId, askId } = await asked();
    expect((await answer(tripId, askId, "accept")).status).toBe(200);
    expect((await finish(tripId, MID + 20)).status).toBe(200);
    expect(delayOf((await row(tripId)).fare_lines)).toHaveLength(1);
    const fleetId = (await sim.db.selectFrom("fleets").select("fleet_id").executeTakeFirstOrThrow()).fleet_id;
    await sim.db.updateTable("fleets").set({ org_number: "556036-0793" }).where("fleet_id", "=", fleetId).execute();
    await sim.db.updateTable("riders").set({ first_name: "Sara" }).where("rider_id", "=", rider.id).execute();
    await publish({ mode: "off" }); // switched off later: only then the rule may go
    expect((await vatRules(LINE_TYPES.filter((t) => t !== "delay"))).status).toBe(200);
    const fv = (await owner.get(`/admin/fleets/${fleetId}`)).body["fleet"]["version"];
    expect((await owner.send("PUT", `/admin/fleets/${fleetId}/seller-details`, { expectedVersion: fv, vatNumber: "SE556036079301", vatRegisteredFrom: "2026-01-01", reason: "Registration certificate" })).status).toBe(200);
    const ok = await owner.get(`/admin/trips/${plain.tripId}/invoice`);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const no = await owner.get(`/admin/trips/${tripId}/invoice`);
    expect([no.status, no.body["reason"], no.body["details"]]).toEqual([409, "invoice_vat_rules_missing", ["delay"]]);
    expect((await vatRules()).status).toBe(200);
    const inv = await owner.get(`/admin/trips/${tripId}/invoice`);
    expect(inv.status, JSON.stringify(inv.body)).toBe(200);
    expect((inv.body["invoice"]["lines"] as Json[]).map((l) => l["lineType"])).toContain("delay");
  });
});
