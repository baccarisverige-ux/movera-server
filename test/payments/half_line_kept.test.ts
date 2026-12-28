import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * L-HALF-LINE-WAITING repair (1): a much cheaper route keeps its "never below half" line (contract.json#onTrip.routeChange.price)
 * when the waiting is priced, and the waiting is paid ON TOP of it (waiting is paid time, never part of the half).
 * For each waiting (at the pickup, set by an admin, at a stop), in the car and by card, with and without a raise:
 *   - control: the same cheap route booked as it is (no floor), without and with the waiting: what the waiting adds;
 *   - floor: booked long, changed to the cheap route (floor line), without and with the waiting: must add exactly that.
 * The control rides have no floor line: their numbers must be the ones of the server before the repair (TODAY).
 */
const F = cardFake();
const RAISE = 2_000;
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const LONG = { distance: 8000, duration: 1080 };
const SHORT = { distance: 400, duration: 60 };
const NEAR = { address: "Near the pickup", lat: 59.3335, lng: 18.0655 };
const ODENPLAN = { address: "Odenplan", ...PLACES.odenplan };
type Line = { code: string; amount: { amountMinor: number } };
type Method = "cash" | "card";
type Waiting = "pickup" | "admin" | "stop";
type Numbers = { fare: number; driver: number; movera: number; paid: number; lines: string[] };
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const row = (id: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const version = async (id: string) => (await owner.trip(id))["version"] as number;

/** What the server answered BEFORE the repair (0a213246) for the control rides, which have no floor line. */
const TODAY: Record<string, Numbers> = {
  "card/0/admin/plain": {"fare":5400,"driver":3920,"movera":1375,"paid":5400,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","app_fee=490","rounding=10"]},
  "card/0/admin/wait": {"fare":12100,"driver":10050,"movera":1945,"paid":12100,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","waiting=6130","app_fee=1103","rounding=-33"]},
  "card/0/pickup/plain": {"fare":5400,"driver":3920,"movera":1375,"paid":5400,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","app_fee=490","rounding=10"]},
  "card/0/pickup/wait": {"fare":10800,"driver":8824,"movera":1871,"paid":10800,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","waiting=4904","app_fee=980","rounding=16"]},
  "card/0/stop/plain": {"fare":7000,"driver":5120,"movera":1775,"paid":7000,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","stops=1500","app_fee=640","rounding=-40"]},
  "card/0/stop/wait": {"fare":9800,"driver":7620,"movera":2075,"paid":9800,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","stops=1500","stop_waiting=2500","app_fee=890","rounding=10"]},
  "card/2000/admin/plain": {"fare":7400,"driver":5920,"movera":1375,"paid":7400,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","app_fee=490","rounding=10","rider_raise=2000"]},
  "card/2000/admin/wait": {"fare":14100,"driver":12050,"movera":1945,"paid":14100,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","waiting=6130","app_fee=1103","rounding=-33","rider_raise=2000"]},
  "card/2000/pickup/plain": {"fare":7400,"driver":5920,"movera":1375,"paid":7400,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","app_fee=490","rounding=10","rider_raise=2000"]},
  "card/2000/pickup/wait": {"fare":12800,"driver":10824,"movera":1871,"paid":12800,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","waiting=4904","app_fee=980","rounding=16","rider_raise=2000"]},
  "card/2000/stop/plain": {"fare":9000,"driver":7120,"movera":1775,"paid":9000,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","stops=1500","app_fee=640","rounding=-40","rider_raise=2000"]},
  "card/2000/stop/wait": {"fare":11800,"driver":9620,"movera":2075,"paid":11800,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","stops=1500","stop_waiting=2500","app_fee=890","rounding=10","rider_raise=2000"]},
  "cash/0/admin/plain": {"fare":5400,"driver":3920,"movera":1375,"paid":5400,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","app_fee=490","rounding=10"]},
  "cash/0/admin/wait": {"fare":12100,"driver":10050,"movera":1945,"paid":12100,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","waiting=6130","app_fee=1103","rounding=-33"]},
  "cash/0/pickup/plain": {"fare":5400,"driver":3920,"movera":1375,"paid":5400,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","app_fee=490","rounding=10"]},
  "cash/0/pickup/wait": {"fare":10800,"driver":8824,"movera":1871,"paid":10800,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","waiting=4904","app_fee=980","rounding=16"]},
  "cash/0/stop/plain": {"fare":7000,"driver":5120,"movera":1775,"paid":7000,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","stops=1500","app_fee=640","rounding=-40"]},
  "cash/0/stop/wait": {"fare":9800,"driver":7620,"movera":2075,"paid":9800,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","stops=1500","stop_waiting=2500","app_fee=890","rounding=10"]},
  "cash/2000/admin/plain": {"fare":7400,"driver":5920,"movera":1375,"paid":7400,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","app_fee=490","rounding=10","rider_raise=2000"]},
  "cash/2000/admin/wait": {"fare":14100,"driver":12050,"movera":1945,"paid":14100,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","waiting=6130","app_fee=1103","rounding=-33","rider_raise=2000"]},
  "cash/2000/pickup/plain": {"fare":7400,"driver":5920,"movera":1375,"paid":7400,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","app_fee=490","rounding=10","rider_raise=2000"]},
  "cash/2000/pickup/wait": {"fare":12800,"driver":10824,"movera":1871,"paid":12800,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","waiting=4904","app_fee=980","rounding=16","rider_raise=2000"]},
  "cash/2000/stop/plain": {"fare":9000,"driver":7120,"movera":1775,"paid":9000,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","stops=1500","app_fee=640","rounding=-40","rider_raise=2000"]},
  "cash/2000/stop/wait": {"fare":11800,"driver":9620,"movera":2075,"paid":11800,"lines":["base=2900","distance=480","time=400","minimum_adjust=1120","stops=1500","stop_waiting=2500","app_fee=890","rounding=10","rider_raise=2000"]},
};

beforeEach(async () => {
  osrm = await fakeOsrm(LONG);
  sim = await Sim.start({ osrmUrl: osrm.url, stripe: F.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  F.reset();
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
});
afterEach(async () => {
  setCardStripe(null);
  await sim.stop();
  await osrm.close();
});

/** One ride. `floor`: booked long, changed to the cheap route while the driver comes; else booked on the cheap route. */
async function ride(method: Method, raise: number, kind: Waiting, floor: boolean, waiting: boolean): Promise<Numbers> {
  F.reset();
  await driver.moveTo(PLACES.nearSergels);
  const stops: Json[] = kind === "stop" ? [ODENPLAN] : [];
  const dropoff = floor ? PLACES.medborgar : NEAR;
  osrm.set(floor ? LONG : SHORT);
  const quote = (await rider.post("/quotes", { pickup: PLACES.sergels, dropoff, stops: floor ? [] : stops, categoryIds: ["economy"] })).body["quotes"][0] as Json;
  const booked = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff, stops: floor ? [] : stops, kind: "live", ...(method === "card" ? { paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` } : { paymentMethod: "cash" }) });
  expect(booked.status, JSON.stringify(booked.body)).toBe(201);
  const id = booked.body["tripId"] as string;
  if (raise > 0) {
    const up = await sim.request("POST", `/trips/${id}/raise-price`, rider.token, { increase: sek(raise), expectedVersion: await version(id) }, { headers: { "x-contract-version": "0.18.245" } });
    expect(up.status, JSON.stringify(up.body)).toBe(200);
  }
  await sim.tick();
  const offer = await driver.offerFor(id);
  expect(offer, "setup: an offer").toBeDefined();
  expect((await driver.accept(offer!)).status).toBe(200);
  if (floor) {
    osrm.set(SHORT);
    const asked = await rider.post(`/trips/${id}/route-quote`, { expectedVersion: await version(id), dropoff: NEAR, stops });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    const patched = await rider.send("PATCH", `/trips/${id}`, { expectedVersion: await version(id), routeQuoteId: asked.body["routeQuoteId"] });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    const change = (await driver.trip(id))["routeChange"] as Json | undefined;
    if (change?.["status"] === "pending") expect((await driver.command(id, "route-change/accept", { changeId: change["changeId"] })).status).toBe(200);
    const t = await row(id);
    expect(Number(t.fare_minor), "setup: the floor holds").toBe(Math.ceil((Number(t.booked_fare_minor) + raise) / 2));
  }
  await drive(driver, id, "arrived");
  if (waiting && kind === "pickup") await sim.advance(9 * 60);
  await drive(driver, id, "in_trip");
  if (waiting && kind === "admin") {
    const res = await owner.post(`/admin/trips/${id}/adjust`, { expectedVersion: await version(id), waitingSeconds: 300, reason: "the clock was wrong" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }
  if (kind === "stop") {
    const at = async (verb: "arrive" | "leave") => expect((await driver.post(`/driver/trips/${id}/stops/0/${verb}`, { expectedVersion: (await driver.trip(id))["version"] })).status).toBe(200);
    await driver.moveTo(PLACES.odenplan);
    await at("arrive");
    if (waiting) await sim.advance(5 * 60);
    await at("leave");
  }
  await sim.advance(60);
  await driver.moveTo(NEAR);
  const done = await driver.command(id, "complete");
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  await cardSweep(sim.db, sim.clock.now);
  const t = await row(id);
  const lines = t.fare_lines as Line[];
  expect(lines.reduce((s, l) => s + Number(l.amount.amountMinor), 0), "the lines add up to the price").toBe(Number(t.fare_minor));
  for (const code of new Set(lines.map((l) => l.code))) expect(lines.filter((l) => l.code === code).length, `one ${code} line`).toBe(1);
  return {
    fare: Number(t.fare_minor),
    driver: Number(t.driver_earnings_minor),
    movera: Number(t.commission_minor),
    paid: method === "card" ? F.totalPaid() : Number(t.cash_collected_minor),
    lines: lines.map((l) => `${l.code}=${Number(l.amount.amountMinor)}`),
  };
}

const minor = (lines: string[], code: string) => lines.filter((l) => l.startsWith(`${code}=`)).reduce((s, l) => s + Number(l.split("=")[1]), 0);

describe("the 'never below half' line stays, the waiting comes on top", () => {
  describe.each(["cash", "card"] as const)("%s", (method) => {
    describe.each([0, RAISE])("raise %i", (raise) => {
      it.each(["pickup", "admin", "stop"] as const)("waiting %s", async (kind) => {
        const control = await ride(method, raise, kind, false, false);
        const controlWait = await ride(method, raise, kind, false, true);
        expect(control, "a ride with no floor line: the same numbers as before the repair").toEqual(TODAY[`${method}/${raise}/${kind}/plain`]);
        expect(controlWait, "a ride with no floor line: the same numbers as before the repair").toEqual(TODAY[`${method}/${raise}/${kind}/wait`]);
        const floor = await ride(method, raise, kind, true, false);
        const floorWait = await ride(method, raise, kind, true, true);
        console.log(`F15 ${method} raise ${raise} ${kind}:`, JSON.stringify({ floor, floorWait }));
        expect(controlWait.fare, "setup: the waiting is charged").toBeGreaterThan(control.fare);
        expect(minor(floor.lines, "adjustment"), "setup: the floor line").toBeGreaterThan(0);
        // The waiting adds the same to the floor ride as to the ride without a floor: fare, driver, Movera, paid.
        expect({ fare: floorWait.fare - floor.fare, driver: floorWait.driver - floor.driver, movera: floorWait.movera - floor.movera, paid: floorWait.paid - floor.paid }).toEqual({
          fare: controlWait.fare - control.fare,
          driver: controlWait.driver - control.driver,
          movera: controlWait.movera - control.movera,
          paid: controlWait.paid - control.paid,
        });
        // The floor line itself is unchanged, the raise is there once, and what is paid is the price.
        expect(minor(floorWait.lines, "adjustment")).toBe(minor(floor.lines, "adjustment"));
        expect(minor(floorWait.lines, "rider_raise")).toBe(raise);
        expect(floorWait.paid).toBe(floorWait.fare);
      });
    });
  });
});

describe("the half line goes when the route is long again (K, 2026-12-22)", () => {
  /** Booked long, changed to the cheap route (half line), then back to the same long route; `waiting` at the pickup. */
  async function longShortLong(waiting: boolean, back: boolean) {
    await driver.moveTo(PLACES.nearSergels);
    osrm.set(LONG);
    const quote = (await rider.post("/quotes", { pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], categoryIds: ["economy"] })).body["quotes"][0] as Json;
    const booked = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "cash" });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const id = booked.body["tripId"] as string;
    await sim.tick();
    expect((await driver.accept((await driver.offerFor(id))!)).status).toBe(200);
    const change = async (to: Json, leg: { distance: number; duration: number }) => {
      osrm.set(leg);
      const asked = await rider.post(`/trips/${id}/route-quote`, { expectedVersion: await version(id), dropoff: to, stops: [] });
      expect(asked.status, JSON.stringify(asked.body)).toBe(201);
      expect((await rider.send("PATCH", `/trips/${id}`, { expectedVersion: await version(id), routeQuoteId: asked.body["routeQuoteId"] })).status).toBe(200);
      const c = (await driver.trip(id))["routeChange"] as Json | undefined;
      if (c?.["status"] === "pending") expect((await driver.command(id, "route-change/accept", { changeId: c["changeId"] })).status).toBe(200);
    };
    if (back) {
      await change(NEAR, SHORT);
      await change(PLACES.medborgar, LONG);
    }
    await drive(driver, id, "arrived");
    if (waiting) await sim.advance(9 * 60);
    await drive(driver, id, "in_trip");
    const t = await row(id);
    const lines = t.fare_lines as Line[];
    expect(lines.reduce((s, l) => s + Number(l.amount.amountMinor), 0), "the lines add up to the price").toBe(Number(t.fare_minor));
    return { fare: Number(t.fare_minor), driver: Number(t.driver_earnings_minor), waiting: minor(lines.map((l) => `${l.code}=${Number(l.amount.amountMinor)}`), "waiting") };
  }

  it("long, short, long again and paid waiting: the price of the long ride with the waiting, no half line on top", async () => {
    const plain = await longShortLong(true, false);
    expect(plain.waiting, "setup: the waiting is charged").toBeGreaterThan(0);
    await sim.stop();
    await osrm.close();
    osrm = await fakeOsrm(LONG);
    sim = await Sim.start({ osrmUrl: osrm.url, stripe: F.api });
    await bankPayoutsOnEverywhere(sim.database.db);
    rider = await sim.rider(0);
    driver = await sim.driver(1, PLACES.nearSergels);
    owner = await sim.owner();
    const moved = await longShortLong(true, true);
    console.log("F18 long-short-long + waiting:", JSON.stringify({ plain, moved }));
    expect(moved).toEqual(plain);
  });
});

describe("F18: a change back to a longer route takes the old half line off (K, contract.json#onTrip.routeChange.price)", () => {
  const SHORTER = { distance: 200, duration: 30 };
  const NEARER = { address: "Very near the pickup", lat: 59.3328, lng: 18.0651 };
  type Leg = { to: Json; leg: { distance: number; duration: number }; stops?: Json[] };
  const TO_SHORT: Leg = { to: NEAR, leg: SHORT };
  const TO_SHORTER: Leg = { to: NEARER, leg: SHORTER };
  const TO_LONG: Leg = { to: PLACES.medborgar, leg: LONG };

  /** Booked long to Medborgarplatsen, the route changes in `legs` while the driver comes, then the ride to its end. */
  async function path(method: Method, raise: number, legs: Leg[], waiting: boolean, inCar: Leg[] = []) {
    F.reset();
    await driver.moveTo(PLACES.nearSergels);
    osrm.set(LONG);
    const quote = (await rider.post("/quotes", { pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], categoryIds: ["economy"] })).body["quotes"][0] as Json;
    const booked = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", ...(method === "card" ? { paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` } : { paymentMethod: "cash" }) });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const id = booked.body["tripId"] as string;
    if (raise > 0) {
      const up = await sim.request("POST", `/trips/${id}/raise-price`, rider.token, { increase: sek(raise), expectedVersion: await version(id) }, { headers: { "x-contract-version": "0.18.245" } });
      expect(up.status, JSON.stringify(up.body)).toBe(200);
    }
    await sim.tick();
    expect((await driver.accept((await driver.offerFor(id))!)).status).toBe(200);
    const steps: number[] = [];
    let dropoffNow: Json = PLACES.medborgar;
    const changeTo = async ({ to, leg, stops }: Leg) => {
      dropoffNow = to;
      osrm.set(leg);
      const asked = await rider.post(`/trips/${id}/route-quote`, { expectedVersion: await version(id), dropoff: to, stops: stops ?? [] });
      expect(asked.status, JSON.stringify(asked.body)).toBe(201);
      expect((await rider.send("PATCH", `/trips/${id}`, { expectedVersion: await version(id), routeQuoteId: asked.body["routeQuoteId"] })).status).toBe(200);
      const c = (await driver.trip(id))["routeChange"] as Json | undefined;
      if (c?.["status"] === "pending") expect((await driver.command(id, "route-change/accept", { changeId: c["changeId"] })).status).toBe(200);
      steps.push(Number((await row(id)).fare_minor));
    };
    for (const leg of legs) await changeTo(leg);
    await drive(driver, id, "arrived");
    if (waiting) await sim.advance(9 * 60);
    await drive(driver, id, "in_trip");
    for (const leg of inCar) await changeTo(leg);
    await sim.advance(60);
    await driver.moveTo(dropoffNow as { lat: number; lng: number });
    const done = await driver.command(id, "complete");
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    await cardSweep(sim.db, sim.clock.now);
    const t = await row(id);
    const lines = t.fare_lines as Line[];
    expect(lines.reduce((s, l) => s + Number(l.amount.amountMinor), 0), "the lines add up to the price").toBe(Number(t.fare_minor));
    for (const code of new Set(lines.map((l) => l.code))) expect(lines.filter((l) => l.code === code).length, `one ${code} line`).toBe(1);
    return { steps, end: { fare: Number(t.fare_minor), driver: Number(t.driver_earnings_minor), paid: method === "card" ? F.totalPaid() : Number(t.cash_collected_minor), half: minor(lines.map((l) => `${l.code}=${Number(l.amount.amountMinor)}`), "adjustment") } };
  }
  /** A fresh world: one ride per world, so the driver is free and the card fake is clean. */
  async function fresh() {
    setCardStripe(null);
    await sim.stop();
    await osrm.close();
    osrm = await fakeOsrm(LONG);
    sim = await Sim.start({ osrmUrl: osrm.url, stripe: F.api });
    await bankPayoutsOnEverywhere(sim.database.db);
    F.reset();
    rider = await sim.rider(0);
    driver = await sim.driver(1, PLACES.nearSergels);
    owner = await sim.owner();
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
    expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
  }

  describe.each(["cash", "card"] as const)("%s: F21, a route change AFTER paid waiting keeps the waiting on top of the half (K)", (method) => {
    // A route between the short one and the half: its own price is under the half.
    const TO_MIDDLE: Leg = { to: NEAR, leg: { distance: 2000, duration: 300 } };
    it.each([0, RAISE])("raise %i: the same short route again in the car keeps the waiting and Movera's part", async (raise) => {
      const once = await path(method, raise, [TO_SHORT], true);
      await fresh();
      const again = await path(method, raise, [TO_SHORT], true, [TO_SHORT]);
      console.log(`F21 ${method} raise ${raise}:`, JSON.stringify({ once: once.end, again }));
      expect(once.end.fare, "setup: half + 9 min waiting").toBe((raise === 0 ? 16_250 : 17_250));
      expect(again.steps.at(-1), "the same route again: the price with the waiting, unchanged").toBe(once.end.fare);
      expect(again.end, "fare, driver's pay, paid and line as without the second change").toEqual(once.end);
    });
    it.each([0, RAISE])("raise %i: a middle route (under the half) in the car: the half + the waiting", async (raise) => {
      const once = await path(method, raise, [TO_SHORT], true);
      await fresh();
      const middle = await path(method, raise, [TO_SHORT], true, [TO_MIDDLE]);
      console.log(`F21 ${method} middle raise ${raise}:`, JSON.stringify({ once: once.end, middle }));
      expect(middle.steps.at(-1)).toBe(raise === 0 ? 16_250 : 17_250);
      expect(middle.end.fare).toBe(middle.steps.at(-1));
      expect(middle.end.paid).toBe(middle.end.fare);
      expect(middle.end.driver, "the driver: the middle route's own pay, more than the short one's").toBeGreaterThan(once.end.driver);
    });
  });

  describe.each(["cash", "card"] as const)("%s: a stop added after the half line", (method) => {
    it.each([
      ["still under half: the line fills the gap only", { distance: 2000, duration: 300 }],
      ["over half: no line", { distance: 8000, duration: 1080 }],
    ] as const)("%s", async (_name, leg) => {
      // The same route with the stop, booked plainly: its own price, no half rule.
      osrm.set(leg);
      const quote = (await rider.post("/quotes", { pickup: PLACES.sergels, dropoff: NEAR, stops: [ODENPLAN], categoryIds: ["economy"] })).body["quotes"][0] as Json;
      const own = Number((quote["total"] as Json)["amountMinor"]);
      const moved = await path(method, 0, [TO_SHORT, { to: NEAR, leg, stops: [ODENPLAN] }], false);
      console.log(`F19 ${method} stop ${_name}:`, JSON.stringify({ own, moved }));
      const half = Math.ceil(21_700 / 2);
      expect(moved.steps).toEqual([half, Math.max(half, own)]);
      expect(moved.end.half).toBe(Math.max(0, half - own));
      expect(moved.end.fare, "the end price is the last route-change price").toBe(Math.max(half, own));
      expect(moved.end.paid).toBe(moved.end.fare);
    });
  });

  describe.each(["cash", "card"] as const)("%s", (method) => {
    describe.each([0, RAISE])("raise %i", (raise) => {
      it.each([
        ["long, short, long", [TO_SHORT, TO_LONG], false, []],
        ["long, short, shorter, long", [TO_SHORT, TO_SHORTER, TO_LONG], false, []],
        ["long, short, long, then paid waiting", [TO_SHORT, TO_LONG], true, []],
        ["long, short, paid waiting, then long again in the car", [TO_SHORT], true, [TO_LONG]],
      ] as const)("%s: the price and the driver's pay of the long ride as booked", async (_name, legs, waiting, inCar: readonly Leg[] = []) => {
        const plain = await path(method, raise, [], waiting);
        await fresh();
        const moved = await path(method, raise, [...legs], waiting, [...inCar]);
        console.log(`F18 ${method} raise ${raise} ${_name}:`, JSON.stringify({ plain, moved }));
        // On the short routes the half line holds (never below half of booked + raise).
        const half = Math.ceil((21_700 + raise) / 2);
        for (const fare of moved.steps.slice(0, -1)) expect(fare, "setup: the half rule on the short routes").toBe(half);
        // Back on the long route: the booked price (with the waiting already charged when the change is in the car).
        expect(moved.steps.at(-1), "back on the long route").toBe(inCar.length > 0 ? plain.end.fare : 21_700 + raise);
        expect(moved.end).toEqual({ ...plain.end, half: 0 });
        expect(moved.end.paid).toBe(moved.end.fare);
      });
    });
  });
});
