import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { haversineKm } from "../../src/maps/routing.js";
import { cardSweep } from "../../src/payments/rideCard.js";
import { PLACEHOLDER_CARD_ID } from "../../src/promotions/cards.js";
import { debtOf } from "../../src/rules/commission.js";
import { takeBackLateBooked, takeBackNotHeading } from "../../src/trips/ride.js";
import { cardFake } from "../payments/cardFake.js";
import { drive, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * A ride that loses its driver before boarding: the next driver's pay is the ride's pay as it stood at that moment,
 * without what was the first driver's own (his pickup pay, staff's change to his pay, his waiting money). The rider's
 * price holds no waiting money of a driver who is gone. Price = driver + Movera + old debt, to the öre, at every step.
 */
const FAR = { lat: 59.1955, lng: 17.83, label: "Far south" };
const NEAR = { lat: 59.3143, lng: 18.0735, label: "Near" };
const MIDDLE = { lat: 59.3225, lng: 18.071, label: "On the way" };
const router = {
  route: async (points: { lat: number; lng: number }[]) => {
    let km = 0;
    for (let i = 1; i < points.length; i++) km += haversineKm(points[i - 1]!, points[i]!) * 1.3;
    return { distanceMeters: Math.round(km * 1000), durationSeconds: Math.round(km * 75), source: "osrm" };
  },
} as never;
const F = cardFake();
let sim: Sim, rider: Rider, other: Rider, owner: Admin, all: Driver[];

beforeAll(async () => {
  sim = await Sim.start({ router, stripe: F.api });
  rider = await sim.rider(0);
  other = await sim.rider(1);
  all = [await sim.driver(1, PLACES.nearSergels), await sim.driver(2, PLACES.odenplan), await sim.driver(0, PLACES.odenplan)];
  owner = await sim.owner();
});
afterAll(async () => sim.stop());
afterEach(async () => {
  // The next test starts hours later, without a ride, all three drivers free in their places.
  owner = await sim.admin("super");
  for (const t of await sim.db.selectFrom("trips").select("trip_id").where("ended_at", "is", null).execute()) await ok(owner.tripCommand(t.trip_id, "cancel", { reasonCode: "admin_other", note: "test", expectedVersion: (await row(t.trip_id)).version }));
  await sim.advance(3600);
  await sim.db.updateTable("drivers").set({ online_status: "online", offline_after_trip: false, next_trips_off: false }).where("driver_id", "in", all.map((d) => d.id)).execute();
  for (const [i, d] of all.entries()) await d.moveTo(i === 0 ? PLACES.nearSergels : PLACES.odenplan);
  await sim.tick();
});

const row = (tripId: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const ok = async (res: Promise<{ status: number; body: Json }>) => {
  const r = await res;
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return r.body;
};
/** The stored money; the three parts always add up to the rider's price, and so do its lines. */
async function money(tripId: string) {
  const t = await row(tripId);
  const lines = t.fare_lines as { code: string; amount: { amountMinor: number } }[];
  const m = { price: Number(t.fare_minor), driver: Number(t.driver_earnings_minor), pickup: Number(t.pickup_pay_minor ?? 0), bonus: Number(t.driver_bonus_minor ?? 0), movera: Number(t.commission_minor), waiting: lines.filter((l) => l.code === "waiting").reduce((s, l) => s + l.amount.amountMinor, 0) };
  expect(m.driver + m.pickup + m.bonus + m.movera + debtOf(lines), `parts ${JSON.stringify(m)}`).toBe(m.price);
  expect(lines.filter((l) => l.code !== "discount").reduce((s, l) => s + l.amount.amountMinor, 0), `lines ${JSON.stringify(lines)}`).toBe(m.price);
  return m;
}
/** The next driver of the ride: gets an offer with the ride's pay and takes it. */
async function take(tripId: string, pool: Driver[] = all): Promise<{ driver: Driver; offer: Json }> {
  for (let i = 0; i < 40; i++) {
    for (const driver of pool) {
      const offer = await driver.offerFor(tripId);
      if (!offer) continue;
      const before = await money(tripId);
      expect(offer.driverEarnings.amountMinor, "the offer shows the ride's pay").toBe(before.driver + before.bonus);
      await ok(driver.accept(offer));
      const after = await money(tripId);
      expect(after.pickup, "his own pickup pay").toBe(offer.pickupPay?.amountMinor ?? 0);
      expect(after.driver).toBe(before.driver);
      return { driver, offer };
    }
    await sim.advance(5);
  }
  throw new Error(`no offer ${(await row(tripId)).status}`);
}
const leave = (d: Driver, tripId: string) => ok(d.command(tripId, "cancel", { reasonCode: "rider_not_at_pickup" }));
const reassign = async (tripId: string) => ok(owner.tripCommand(tripId, "reassign", { expectedVersion: (await row(tripId)).version, reasonCode: "admin_operational", note: "check" }));
const adjust = async (tripId: string, body: Json) => ok(owner.tripCommand(tripId, "adjust", { expectedVersion: (await row(tripId)).version, reason: "check", ...body }));
async function upgrade(tripId: string) {
  const q = await ok(rider.post(`/trips/${tripId}/upgrade-quote`, { context: "cancel_sheet" }));
  await ok(rider.command(tripId, "upgrade", { upgradeQuoteId: q.upgradeQuoteId }));
}
const raise = (tripId: string, kr: number) => ok(rider.command(tripId, "raise-price", { increase: { amountMinor: kr * 100, currency: "SEK" } }));
/** A new route; with a driver he says yes. */
async function route(tripId: string, dropoff: Json, stops: Json[] = [], driver?: Driver) {
  const v = (await row(tripId)).version;
  const q = await ok(rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: v, dropoff, stops }));
  const p = await ok(rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, routeQuoteId: q.routeQuoteId }));
  if (driver) await ok(driver.command(tripId, "route-change/accept", { changeId: p.routeChange.changeId }));
}
/** Driven to the end: what the last driver was really paid. */
async function finish(d: Driver, tripId: string) {
  await drive(d, tripId, "in_trip");
  await sim.advance(900);
  const t = await row(tripId);
  await d.moveTo(t.dropoff as { lat: number; lng: number });
  const m = await money(tripId);
  await ok(d.command(tripId, "complete", { cashCollected: { amountMinor: m.price, currency: "SEK" } }));
  const end = await money(tripId);
  const paid = await sim.db.selectFrom("earnings_entries").select(["kind", "amount_minor"]).where("trip_id", "=", tripId).where("driver_id", "=", d.id).execute();
  const of = (kind: string) => paid.filter((e) => e.kind === kind).reduce((s, e) => s + Number(e.amount_minor), 0);
  return { ...end, paidTrip: of("trip"), paidPickup: of("pickup_pay"), paidAdjustment: of("adjustment") };
}
const others = (...gone: Driver[]) => all.filter((d) => !gone.includes(d));

const kept = (m: Awaited<ReturnType<typeof money>>) => ({ price: m.price, driver: m.driver, waiting: m.waiting });
/** The rule: what the next driver gets and the rider pays is the ride as it stood when the first one left. */
async function sameRide(tripId: string, before: Awaited<ReturnType<typeof money>>) {
  const after = await money(tripId);
  expect(kept(after)).toEqual(kept(before));
  expect(after.pickup, "no pickup pay of a driver who is gone").toBe(0);
  return after;
}

/** He waits at the pickup and staff correct his waiting to five paid minutes. */
async function waited(d: Driver, tripId: string) {
  await drive(d, tripId, "arrived");
  await sim.advance(600);
  await adjust(tripId, { waitingSeconds: 300 });
  expect((await money(tripId)).waiting, "setup: his waiting is on the price").toBeGreaterThan(0);
}

describe("a live ride changes driver before boarding", () => {
  type Case = [name: string, search: (id: string) => Promise<unknown>, driver: (id: string, d: Driver) => Promise<unknown>, from: Json];
  const none = async () => undefined;
  const cases: Case[] = [
    ["N1 nothing changed", none, none, NEAR],
    ["N2 a paid upgrade", upgrade, none, NEAR],
    ["N3 the route made shorter with the driver", none, (id, d) => route(id, NEAR, [], d), FAR],
    ["N3 the route made longer with the driver", none, (id, d) => route(id, FAR, [], d), NEAR],
    ["N3 a stop added with the driver", none, (id, d) => route(id, NEAR, [MIDDLE], d), NEAR],
    ["N3 the route changed while searching", (id) => route(id, NEAR), none, FAR],
    ["N4 a raise", (id) => raise(id, 20), none, NEAR],
    ["N5 an upgrade, a raise and a shorter route", async (id) => { await upgrade(id); await raise(id, 20); }, (id, d) => route(id, NEAR, [], d), FAR],
  ];
  for (const [name, search, driver, from] of cases) {
    it(`${name}: the next driver gets the ride's pay, to the end`, async () => {
      const { tripId } = await rider.book({ dropoff: from });
      await search(tripId);
      const first = await take(tripId);
      await drive(first.driver, tripId, "driver_to_pickup");
      await driver(tripId, first.driver);
      const before = await money(tripId);
      await leave(first.driver, tripId);
      await sameRide(tripId, before);
      const next = await take(tripId, others(first.driver));
      const end = await finish(next.driver, tripId);
      expect({ price: end.price, driver: end.driver, paid: end.paidTrip, pickup: end.paidPickup }).toEqual({ price: before.price, driver: before.driver, paid: before.driver, pickup: next.offer.pickupPay?.amountMinor ?? 0 });
    });
  }

  it("N6 a price changed by staff in an older version: the pay stored with it is kept", async () => {
    const { tripId } = await rider.book();
    const first = await take(tripId);
    const m = await money(tripId);
    const t = await row(tripId);
    // As that version wrote it: one line with the difference, the driver's pay by the same share.
    const driver = Math.round((m.driver * (m.price + 1000)) / m.price);
    await sim.db.updateTable("trips").set({ fare_minor: m.price + 1000, driver_earnings_minor: driver, commission_minor: m.price + 1000 - driver - m.pickup, fare_lines: JSON.stringify([...(t.fare_lines as Json[]), { code: "adjustment", amount: { amountMinor: 1000, currency: "SEK" } }]) }).where("trip_id", "=", tripId).execute();
    await leave(first.driver, tripId);
    expect((await money(tripId)).driver).toBe(driver);
  });

  it("N7 staff changed the first driver's pay: his alone", async () => {
    const { tripId } = await rider.book();
    const first = await take(tripId);
    const before = await money(tripId);
    await adjust(tripId, { driverPay: { amountMinor: before.driver + before.pickup + 2500, currency: "SEK" } });
    expect(Number((await row(tripId)).driver_adjustments_minor)).toBe(2500);
    await leave(first.driver, tripId);
    await sameRide(tripId, before);
    expect(Number((await row(tripId)).driver_adjustments_minor)).toBe(0);
    const next = await take(tripId, others(first.driver));
    expect((await finish(next.driver, tripId)).paidAdjustment).toBe(0);
  });

  it("N8 each driver gets his own pickup pay", async () => {
    await all[0]!.moveTo({ lat: 59.36, lng: 18.06 });
    const { tripId } = await rider.book();
    await owner.tripCommand(tripId, "assign", { expectedVersion: (await row(tripId)).version, driverId: all[0]!.id });
    const first = await take(tripId, [all[0]!]);
    expect(first.offer.pickupPay.amountMinor).toBeGreaterThan(0);
    await leave(first.driver, tripId);
    const next = await take(tripId, others(first.driver));
    expect(next.offer.pickupPay.amountMinor).not.toBe(first.offer.pickupPay.amountMinor);
    expect((await finish(next.driver, tripId)).paidPickup).toBe(next.offer.pickupPay.amountMinor);
  });

  it("N9 two driver changes in a row: no drift", async () => {
    const { tripId } = await rider.book({ dropoff: FAR });
    await raise(tripId, 7);
    const first = await take(tripId);
    await route(tripId, NEAR, [MIDDLE], first.driver);
    const before = await money(tripId);
    await leave(first.driver, tripId);
    await sameRide(tripId, before);
    const second = await take(tripId, others(first.driver));
    await leave(second.driver, tripId);
    await sameRide(tripId, before);
    const third = await take(tripId, others(first.driver, second.driver));
    expect((await finish(third.driver, tripId)).paidTrip).toBe(before.driver);
  });
});

describe("N10 every road on which a ride loses its driver", () => {
  const roads: [string, (id: string, d: Driver) => Promise<unknown>][] = [
    ["he cancels", (id, d) => leave(d, id)],
    ["staff give it to another", (id) => reassign(id)],
    ["he does not head to the pickup", (id) => sim.db.transaction().execute(async (trx) => takeBackNotHeading(trx, await row(id), sim.clock.now))],
  ];
  for (const [name, lose] of roads) {
    it(`${name}: the changed route's pay`, async () => {
      const { tripId } = await rider.book({ dropoff: FAR });
      const first = await take(tripId);
      await drive(first.driver, tripId, "driver_to_pickup");
      await route(tripId, NEAR, [], first.driver);
      const before = await money(tripId);
      await lose(tripId, first.driver);
      await sameRide(tripId, before);
    });
  }

  it("the next trip of a driver whose car went silent: the upgraded pay", async () => {
    const a = all[0]!;
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "in", others(a).map((d) => d.id)).execute();
    const current = await other.book();
    await take(current.tripId, [a]);
    await drive(a, current.tripId, "in_trip");
    await a.moveTo({ lat: 59.318, lng: 18.0718 });
    const { tripId } = await rider.book();
    await upgrade(tripId);
    await take(tripId, [a]);
    expect((await row(tripId)).next_after_trip_id).toBe(current.tripId);
    const before = await money(tripId);
    const longAgo = new Date(sim.clock.now.getTime() - 4 * 3600_000);
    await sim.db.updateTable("driver_locations").set({ received_at: longAgo }).where("driver_id", "=", a.id).execute();
    await sim.db.updateTable("trips").set({ boarded_at: longAgo }).where("trip_id", "=", current.tripId).execute();
    await sim.db.updateTable("timers").set({ due_at: sim.clock.now }).where("kind", "=", "driver_silence").where("ref_id", "=", current.tripId).execute();
    await sim.tick();
    expect((await row(tripId)).driver_id).toBeNull();
    await sameRide(tripId, before);
    await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "in", others(a).map((d) => d.id)).execute();
  });
});

describe("N11 a booked ride changes driver", () => {
  const minutes = (m: number) => new Date(sim.clock.now.getTime() + m * 60_000).toISOString();
  const pass = async (min: number) => {
    for (let i = 0; i < min; i += 5) {
      sim.clock.now = new Date(sim.clock.now.getTime() + 5 * 60_000);
      for (const d of all) await d.heartbeat();
      await sim.tick();
    }
  };
  const quote = async (at: string, dropoff: Json) => (await ok(rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at, dropoff }))).quotes[0].quoteId as string;
  const book = async (at: string, dropoff: Json) => (await ok(rider.post("/trips", { quoteId: await quote(at, dropoff), categoryId: "economy", pickup: PLACES.sergels, dropoff, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "cash" }))).tripId as string;
  const fromList = (d: Driver, tripId: string) => ok(d.post(`/driver/reservations/${tripId}/accept`, {}));
  const giveBack = (d: Driver, tripId: string) => ok(d.post(`/driver/reservations/${tripId}/release`, { reasonCode: "scheduled_other" }));

  it("the route changed, then given back to the list: the next from the list gets the same", async () => {
    const tripId = await book(minutes(300), FAR);
    await fromList(all[0]!, tripId);
    await route(tripId, NEAR, [], all[0]!);
    const before = await money(tripId);
    await giveBack(all[0]!, tripId);
    await sameRide(tripId, before);
    await fromList(all[1]!, tripId);
    await sameRide(tripId, before);
  });

  it("the route changed, started, taken back for being late: the same", async () => {
    const at = minutes(180);
    const tripId = await book(at, FAR);
    await fromList(all[0]!, tripId);
    await route(tripId, NEAR, [], all[0]!);
    await pass(155);
    await ok(all[0]!.post(`/driver/reservations/${tripId}/start`, {}));
    const before = await money(tripId);
    expect(await sim.db.transaction().execute(async (trx) => takeBackLateBooked(trx, await row(tripId), sim.clock.now, 45 * 60))).toBe(true);
    await sameRide(tripId, before);
  });

  it("he waited at the pickup, staff give it to another: without his waiting", async () => {
    const at = minutes(180);
    const tripId = await book(at, NEAR);
    await fromList(all[0]!, tripId);
    await pass(155);
    await ok(all[0]!.post(`/driver/reservations/${tripId}/start`, {}));
    await pass(25);
    const before = await money(tripId);
    await waited(all[0]!, tripId);
    await reassign(tripId);
    await sameRide(tripId, before);
  });

  it("taken from an offer with pickup pay, moved to later, given back: the pickup pay goes with him", async () => {
    const zone = (min: number) => sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...((doc.reservations as Json | undefined) ?? {}), dispatchBeforeMin: min, exclusiveBeforeMin: min, radarBeforeMin: min, freeChangeBeforeMin: 60 } }));
    await zone(90);
    const tripId = await book(minutes(180), NEAR);
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "!=", all[1]!.id).execute();
    await pass(90);
    const first = await take(tripId, [all[1]!]);
    expect(first.offer.pickupPay.amountMinor).toBeGreaterThan(0);
    const at = minutes(300);
    await ok(rider.post(`/trips/${tripId}/reschedule`, { quoteId: await quote(at, NEAR), expectedVersion: (await row(tripId)).version }));
    const t = await row(tripId);
    await giveBack(all[1]!, tripId);
    expect({ price: (await row(tripId)).fare_minor, driver: (await row(tripId)).driver_earnings_minor, pickup: Number((await row(tripId)).pickup_pay_minor) }).toEqual({ price: t.fare_minor, driver: t.driver_earnings_minor, pickup: 0 });
    await money(tripId);
    await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "!=", all[1]!.id).execute();
    await fromList(all[0]!, tripId);
    expect((await money(tripId)).pickup).toBe(0);
    await zone(30);
  });
});

describe("the first driver's waiting money", () => {
  for (const [name, change] of [["nothing else changed", null], ["a raise", (id: string) => raise(id, 20)], ["a paid upgrade", upgrade]] as const) {
    it(`${name}: goes with him`, async () => {
      const { tripId } = await rider.book();
      if (change) await change(tripId);
      const first = await take(tripId);
      const before = await money(tripId);
      await waited(first.driver, tripId);
      await leave(first.driver, tripId);
      await sameRide(tripId, before);
    });
  }

  it("a much shorter route (the price at half) before his waiting: goes with him, the half stays", async () => {
    const { tripId } = await rider.book({ dropoff: FAR });
    const first = await take(tripId);
    await drive(first.driver, tripId, "driver_to_pickup");
    await route(tripId, NEAR, [], first.driver);
    const before = await money(tripId);
    await waited(first.driver, tripId);
    await leave(first.driver, tripId);
    await sameRide(tripId, before);
  });

  it("the route changed after his waiting was set: the new route's price without it", async () => {
    const changed = async (wait: boolean) => {
      const { tripId } = await rider.book({ dropoff: FAR });
      const first = await take(tripId);
      if (wait) await waited(first.driver, tripId);
      else await drive(first.driver, tripId, "arrived");
      await route(tripId, MIDDLE, [], first.driver);
      const m = await money(tripId);
      await leave(first.driver, tripId);
      const after = await money(tripId);
      await ok(rider.command(tripId, "cancel", { reasonCode: "plans_changed" }));
      return { m, after };
    };
    const plain = await changed(false);
    const other = await changed(true);
    expect(other.m.waiting).toBeGreaterThan(0);
    expect(kept(other.after)).toEqual(kept(plain.m));
  });

  it("N14 the next driver waits too: his own waiting only, to the end", async () => {
    const { tripId } = await rider.book();
    const first = await take(tripId);
    const before = await money(tripId);
    await waited(first.driver, tripId);
    await reassign(tripId);
    const next = await take(tripId, others(first.driver));
    await drive(next.driver, tripId, "arrived");
    const free = Date.parse(((await row(tripId)).waiting as Json).freeUntil);
    await sim.advance((free - sim.clock.now.getTime()) / 1000 + 120);
    const end = await finish(next.driver, tripId);
    const perMin = ((await row(tripId)).waiting as Json).perMin.amountMinor as number;
    const charged = ((await row(tripId)).waiting as Json).chargedSeconds as number;
    expect(charged).toBeGreaterThanOrEqual(120);
    expect(charged, "his two minutes and the seconds of the buttons").toBeLessThan(180);
    expect(end.paidTrip).toBe(before.driver + Math.round((charged * perMin) / 60));
  });
});

describe("N12 what pays the ride does not move with the driver", () => {
  for (const waits of [false, true]) it(`a wallet part: the same${waits ? ", also when the first driver's waiting goes" : ""}`, async () => {
    const version = (await sim.db.selectFrom("riders").select("version").where("rider_id", "=", rider.id).executeTakeFirstOrThrow()).version;
    await ok(owner.post(`/admin/riders/${rider.id}/wallet-credit`, { expectedVersion: version, amount: { amountMinor: 3000, currency: "SEK" }, reason: "goodwill" }));
    const { tripId } = await rider.book({ dropoff: FAR });
    const first = await take(tripId);
    await route(tripId, NEAR, [], first.driver);
    const before = await money(tripId);
    if (waits) await waited(first.driver, tripId);
    await leave(first.driver, tripId);
    await sameRide(tripId, before);
    const next = await take(tripId, others(first.driver));
    await drive(next.driver, tripId, "in_trip");
    expect(Number((await row(tripId)).wallet_applied_minor)).toBe(3000);
    await sim.advance(900);
    await next.driver.moveTo(NEAR);
    await ok(next.driver.command(tripId, "complete", { cashCollected: { amountMinor: before.price - 3000, currency: "SEK" } }));
    expect(Number((await sim.db.selectFrom("rider_wallets").select("balance_minor").where("rider_id", "=", rider.id).executeTakeFirstOrThrow()).balance_minor)).toBe(0);
  });

  it("a promotion's discount and a card hold: the same, also when the first driver's waiting goes", async () => {
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
    await ok(rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true }));
    const document = JSON.stringify({ promotions: { enabled: true }, moveraCredit: { enabled: true } });
    await sql`
      INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by) VALUES ('country_rules', 'standard-SE', 1, ${document}, now(), NULL)
      ON CONFLICT (doc, zone_id) DO UPDATE SET document = config_live.document || ${document}::jsonb`.execute(sim.db);
    forgetLiveDocuments();
    await ok(owner.get("/admin/promotions/cards"));
    const made = await ok(owner.post("/admin/promotions", { country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", names: { sv: "Test", en: "Test", fr: "Test" }, texts: { sv: "10 %", en: "10 %", fr: "10 %" }, audience: "everyone", percentOff: 10, capMinor: 5000, ridesPerRider: 100, budgetMinor: 1_000_000, startsLocal: "2026-10-01T00:00", endsLocal: "2026-12-31T00:00", cardId: PLACEHOLDER_CARD_ID }));
    await ok(owner.post(`/admin/promotions/${made.promotionId}/start`, { expectedVersion: made.version }));
    const headers = { headers: { "x-contract-version": "0.18.247" } };
    const q = await ok(sim.request("POST", "/quotes", rider.token, { pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], categoryIds: ["economy"], paymentMethod: "card" }, headers));
    const { tripId } = (await ok(sim.request("POST", "/trips", rider.token, { quoteId: q.quotes[0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` }, headers))) as { tripId: string };
    const discount = async () => ((await row(tripId)).fare_lines as Json[]).filter((l) => l.code === "discount").reduce((n, l) => n + l.amount.amountMinor, 0);
    const held = () => F.holds.filter((h) => h.status === "requires_capture").map((h) => h.amountMinor);
    await sim.tick();
    const first = await take(tripId);
    const [before, off, hold] = [await money(tripId), await discount(), held()];
    expect(off).toBeLessThan(0);
    expect(hold).toHaveLength(1);
    await drive(first.driver, tripId, "arrived");
    await sim.advance(600);
    await adjust(tripId, { waitingSeconds: 300 });
    await leave(first.driver, tripId);
    await sameRide(tripId, before);
    expect(await discount()).toBe(off);
    await cardSweep(sim.db, sim.clock.now);
    expect(held()).toEqual(hold);
    const next = await take(tripId, others(first.driver));
    await drive(next.driver, tripId, "in_trip");
    await sim.advance(900);
    await next.driver.moveTo(PLACES.medborgar);
    await ok(next.driver.command(tripId, "complete", {}));
    await cardSweep(sim.db, sim.clock.now);
    expect((await money(tripId)).driver).toBe(before.driver);
    expect([...F.paid.values()].reduce((x, y) => x + y, 0), "what the card paid").toBe(before.price + off);
  });
});
