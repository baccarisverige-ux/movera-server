import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * A raised offer (contract.json#dispatch.raisePrice: the fare and the driver's pay grow by the raise, Movera's share does
 * not) stays in the price, once, when the price is worked out again later. Each case drives the same ride twice, without and
 * with a raise: every number of the second ride is the first one's plus the raise.
 */
const F = cardFake();
const RAISE = 10_000;
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let other: Driver | null;
let owner: Admin;
const BOOKED = { distance: 8000, duration: 1080 };
const BROMMA = { address: "Bromma", lat: 59.3544, lng: 17.9415 };
const minor = (m: unknown) => Number((m as { amountMinor: number }).amountMinor);
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const row = (id: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const version = async (id: string) => (await owner.trip(id))["version"] as number;

beforeEach(async () => {
  osrm = await fakeOsrm(BOOKED);
  sim = await Sim.start({ osrmUrl: osrm.url, stripe: F.api });
  F.reset();
  other = null;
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

type Method = "cash" | "card";
type Way = { stops?: Json[]; searching?: (id: string) => Promise<void>; toPickup?: (id: string) => Promise<void>; onTheWay?: (id: string) => Promise<void>; end?: (id: string) => Promise<void> };
type Numbers = { fare: number; driver: number; movera: number; paid: number; entry: number; raiseLines: number[] };

async function complete(id: string) {
  await sim.advance(60);
  await driver.moveTo(PLACES.medborgar);
  await sim.advance(17 * 60);
  await driver.moveTo(PLACES.medborgar);
  const done = await driver.command(id, "complete");
  expect(done.status, JSON.stringify(done.body)).toBe(200);
}
async function take(id: string, by: Driver) {
  await sim.tick();
  const offer = await by.offerFor(id);
  expect(offer, "setup: an offer").toBeDefined();
  expect((await by.accept(offer!)).status).toBe(200);
}

async function ride(method: Method, raise: number, way: Way, raiseVersion: string | null = "0.18.245"): Promise<Numbers> {
  osrm.set(BOOKED);
  F.reset();
  await driver.moveTo(PLACES.nearSergels);
  await other?.moveTo(PLACES.odenplan);
  const stops = way.stops ?? [];
  const quote = (await rider.post("/quotes", { pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops, categoryIds: ["economy"] })).body["quotes"][0] as Json;
  const booked = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops, kind: "live", ...(method === "card" ? { paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` } : { paymentMethod: "cash" }) });
  expect(booked.status, JSON.stringify(booked.body)).toBe(201);
  const id = booked.body["tripId"] as string;
  if (raise > 0) {
    const up = await sim.request("POST", `/trips/${id}/raise-price`, rider.token, { increase: sek(raise), expectedVersion: await version(id) }, raiseVersion ? { headers: { "x-contract-version": raiseVersion } } : {});
    expect(up.status, JSON.stringify(up.body)).toBe(200);
  }
  await way.searching?.(id);
  await take(id, driver);
  await way.toPickup?.(id);
  await drive(driver, id, "in_trip");
  await way.onTheWay?.(id);
  await (way.end ?? complete)(id);
  await cardSweep(sim.db, sim.clock.now);
  const t = await row(id);
  const entry = await sim.db.selectFrom("earnings_entries").select("amount_minor").where("trip_id", "=", id).where("kind", "=", "trip").executeTakeFirstOrThrow();
  const lines = t.fare_lines as Array<{ code: string; amount: { amountMinor: number } }>;
  expect(lines.reduce((s, l) => s + Number(l.amount.amountMinor), 0), "the lines add up to the price").toBe(Number(t.fare_minor));
  return { fare: Number(t.fare_minor), driver: Number(t.driver_earnings_minor), movera: Number(t.commission_minor), paid: method === "card" ? F.totalPaid() : Number(t.cash_collected_minor), entry: Number(entry.amount_minor), raiseLines: lines.filter((l) => l.code === "rider_raise").map((l) => Number(l.amount.amountMinor)) };
}
async function sameRidePlusRaise(method: Method, way: Way, raiseVersion?: string | null, amount = RAISE) {
  const plain = await ride(method, 0, way);
  const raised = await ride(method, amount, way, raiseVersion);
  expect(raised).toEqual({ fare: plain.fare + amount, driver: plain.driver + amount, movera: plain.movera, paid: plain.paid + amount, entry: plain.entry + amount, raiseLines: [amount] });
  return { plain, raised };
}

const waits = async (id: string) => {
  await drive(driver, id, "arrived");
  await sim.advance(9 * 60);
};
const adminWaiting = async (id: string) => {
  const res = await owner.post(`/admin/trips/${id}/adjust`, { expectedVersion: await version(id), waitingSeconds: 300, reason: "the clock was wrong" });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};
const longerRoute = async (id: string) => {
  osrm.set({ distance: 16000, duration: 1800 });
  const quote = await rider.post(`/trips/${id}/route-quote`, { expectedVersion: await version(id), dropoff: PLACES.medborgar, stops: [BROMMA] });
  expect(quote.status, JSON.stringify(quote.body)).toBe(201);
  const asked = await rider.send("PATCH", `/trips/${id}`, { expectedVersion: await version(id), routeQuoteId: quote.body["routeQuoteId"] });
  expect(asked.status, JSON.stringify(asked.body)).toBe(200);
  const change = (await driver.trip(id))["routeChange"] as Json;
  if (change["status"] === "pending") expect((await driver.command(id, "route-change/accept", { changeId: change["changeId"] })).status).toBe(200);
};
const stopWait = async (id: string) => {
  const at = async (verb: "arrive" | "leave") => expect((await driver.post(`/driver/trips/${id}/stops/0/${verb}`, { expectedVersion: (await driver.trip(id))["version"] })).status).toBe(200);
  await driver.moveTo(PLACES.odenplan);
  await at("arrive");
  await sim.advance(5 * 60);
  await at("leave");
};
const viaOdenplan: Json[] = [{ ...PLACES.odenplan }];

describe("the raise stays in the price, once", () => {
  describe.each(["cash", "card"] as const)("%s", (method) => {
    it("nothing changes after it", () => sameRidePlusRaise(method, {}).then(() => undefined));
    it("paid waiting at the pickup", async () => {
      const { plain } = await sameRidePlusRaise(method, { toPickup: waits });
      expect(plain.fare, "setup: the waiting is charged").toBeGreaterThan(21700);
      // Card: the hold placed with the raise covers it, so nothing is charged beside the holds.
      expect(F.ops("charge")).toEqual([]);
    });
    it("an admin sets the waiting time", async () => void (await sameRidePlusRaise(method, { toPickup: waits, onTheWay: adminWaiting })));
    it("an admin changes the driver's pay", async () =>
      void (await sameRidePlusRaise(method, {
        onTheWay: async (id) => {
          const res = await owner.post(`/admin/trips/${id}/adjust`, { expectedVersion: await version(id), driverPay: sek(minor((await owner.trip(id))["driverTotal"]) + 1500), reason: "a long way to the pickup" });
          expect(res.status, JSON.stringify(res.body)).toBe(200);
        },
      })));
    it("paid waiting at a stop", async () => void (await sameRidePlusRaise(method, { stops: viaOdenplan, onTheWay: stopWait })));
    it("paid waiting at the pickup and at a stop", async () => void (await sameRidePlusRaise(method, { stops: viaOdenplan, toPickup: waits, onTheWay: stopWait })));
    it("a longer route", async () => void (await sameRidePlusRaise(method, { onTheWay: longerRoute })));
    it("a longer route and then paid waiting at the pickup", async () => void (await sameRidePlusRaise(method, { toPickup: async (id) => { await longerRoute(id); await waits(id); } })));
    it("paid waiting at the pickup and then a longer route", async () => void (await sameRidePlusRaise(method, { toPickup: waits, onTheWay: longerRoute })));
    it("the first driver gives the ride back: the next one gets the whole raise", async () => {
      other = await sim.driver(2, PLACES.odenplan);
      const back = async (id: string) => {
        const res = await driver.command(id, "cancel", { reasonCode: "vehicle_issue_before_start" });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        await driver.moveTo(PLACES.odenplan);
        [driver, other] = [other!, driver];
        await driver.moveTo(PLACES.nearSergels);
        await take(id, driver);
      };
      await sameRidePlusRaise(method, { toPickup: back });
    });
  });

  // Contract 0.18.302: such an app's raise is saved only while the booking's hold covers it.
  it("card, an app from before the hold for a raise: what she pays is the price with the raise and the waiting", async () => void (await sameRidePlusRaise("card", { toPickup: waits }, null, 3_000)));

  it("as written (CONTRACT.md, the rider ends the trip early): an early end is priced as driven, the raise is not in it", async () => {
    const early = async (id: string) => {
      await sim.advance(120);
      expect((await rider.command(id, "end-early", { reasonCode: "plans_changed" })).status).toBe(200);
    };
    const plain = await ride("cash", 0, { end: early });
    expect(await ride("cash", RAISE, { end: early })).toEqual(plain);
  });
});
