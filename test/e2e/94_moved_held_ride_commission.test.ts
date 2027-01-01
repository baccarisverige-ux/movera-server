import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { haversineKm } from "../../src/maps/routing.js";
import { setLaterRideCards } from "../../src/payments/cardZone.js";
import { cardSweep } from "../../src/payments/rideCard.js";
import { PLACEHOLDER_CARD_ID } from "../../src/promotions/cards.js";
import { debtOf } from "../../src/rules/commission.js";
import { cardFake } from "../payments/cardFake.js";
import { drive, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * contract.json#moneyBase.commission: what a ride stores as Movera's part is always the price less the driver's pay, his
 * pickup pay, his bonus and an old debt, with the ride's real values of that moment: after every writer, above all when the
 * rider moves a booked ride that a driver holds.
 */
const FAR = { lat: 59.1955, lng: 17.83, label: "Far south" };
const NEAR = { lat: 59.3143, lng: 18.0735, label: "Near" };
const router = {
  route: async (points: { lat: number; lng: number }[]) => {
    let km = 0;
    for (let i = 1; i < points.length; i++) km += haversineKm(points[i - 1]!, points[i]!) * 1.3;
    return { distanceMeters: Math.round(km * 1000), durationSeconds: Math.round(km * 75), source: "osrm" };
  },
} as never;
const V = { headers: { "x-contract-version": "0.18.247" } };
const F = cardFake();
let sim: Sim, rider: Rider, owner: Admin, all: Driver[], A: Driver;

beforeAll(async () => {
  sim = await Sim.start({ router, stripe: F.api, now: new Date("2026-11-05T05:00:00Z") });
  rider = await sim.rider(0);
  all = [await sim.driver(1, PLACES.nearSergels), await sim.driver(2, PLACES.odenplan), await sim.driver(0, PLACES.odenplan)];
  A = all[1]!;
  owner = await sim.owner();
  // A later ride takes no new card today; the rules of one that has it are tested.
  setLaterRideCards(true);
  await sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...((doc.reservations as Json | undefined) ?? {}), dispatchBeforeMin: 90, exclusiveBeforeMin: 90, radarBeforeMin: 90, freeChangeBeforeMin: 60 } }));
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
  await ok(rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true }));
});
afterAll(async () => {
  setLaterRideCards(false);
  await sim.stop();
});
afterEach(async () => {
  owner = await sim.admin("super");
  for (const t of await sim.db.selectFrom("trips").select(["trip_id", "version"]).where("ended_at", "is", null).execute()) await ok(owner.tripCommand(t.trip_id, "cancel", { reasonCode: "admin_other", note: "test", expectedVersion: t.version }));
  await sim.advance(3600);
  await online(all);
});

const online = async (who: Driver[]) => {
  await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "in", all.map((d) => d.id)).execute();
  await sim.db.updateTable("drivers").set({ online_status: "online", offline_after_trip: false, next_trips_off: false }).where("driver_id", "in", ["", ...who.map((d) => d.id)]).execute();
  for (const [i, d] of all.entries()) await d.moveTo(i === 0 ? PLACES.nearSergels : PLACES.odenplan);
};
/** The clock runs far in these rides: a token that ended is renewed first, as the app does; staff sign in again. */
const asRider = async (path: string, body: Json) => {
  await rider.get("/rider/refunds");
  return sim.request("POST", path, rider.token, body, V);
};
const staff = async () => (owner = await sim.admin("super"));
const row = (id: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const version = async (id: string) => (await row(id)).version;
const ok = async (res: Promise<{ status: number; body: Json }>) => {
  const r = await res;
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return r.body;
};
/** The stored money as it is. */
async function stored(id: string) {
  const t = await row(id);
  const lines = t.fare_lines as Json[];
  const m = { price: Number(t.fare_minor), driver: Number(t.driver_earnings_minor), pickup: Number(t.pickup_pay_minor ?? 0), bonus: Number(t.driver_bonus_minor ?? 0), movera: Number(t.commission_minor) };
  return { ...m, sum: m.price - debtOf(lines) - m.driver - m.pickup - m.bonus, discount: lines.filter((l) => l.code === "discount").reduce((n, l) => n + l.amount.amountMinor, 0) };
}
/** The same, and the stored part is the sum. */
async function money(id: string, at = "") {
  const { sum, ...m } = await stored(id);
  expect(m.movera, `${at} ${JSON.stringify(m)}`).toBe(sum);
  return m;
}
const minutes = (m: number) => new Date(sim.clock.now.getTime() + m * 60_000).toISOString();
const pass = async (min: number) => {
  for (let i = 0; i < min; i += 5) {
    sim.clock.now = new Date(sim.clock.now.getTime() + 5 * 60_000);
    for (const d of all) await d.heartbeat();
    await sim.tick();
  }
};
type Booked = { method?: "cash" | "card"; dropoff?: Json };
const quoteAt = async (at: string, o: Booked) =>
  (await ok(asRider("/quotes", { pickup: PLACES.sergels, dropoff: o.dropoff ?? NEAR, stops: [], categoryIds: ["economy"], kind: "scheduled", scheduledAt: at, paymentMethod: o.method ?? "cash" }))).quotes[0].quoteId as string;
async function book(ahead: number, o: Booked = {}) {
  const at = minutes(ahead);
  const pay = o.method === "card" ? { paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` } : { paymentMethod: "cash" };
  return (await ok(asRider("/trips", { quoteId: await quoteAt(at, o), categoryId: "economy", pickup: PLACES.sergels, dropoff: o.dropoff ?? NEAR, stops: [], kind: "scheduled", scheduledAt: at, ...pay }))).tripId as string;
}
async function take(id: string, d: Driver) {
  for (let i = 0; i < 40; i++) {
    const offer = await d.offerFor(id);
    if (offer) {
      await ok(d.accept(offer));
      return offer;
    }
    await sim.advance(5);
  }
  throw new Error(`no offer ${(await row(id)).status}`);
}
/** A booked ride A took from an offer, with pickup pay. */
async function held(o: Booked = {}) {
  await online([A]);
  const id = await book(180, o);
  await pass(90);
  const offer = await take(id, A);
  expect(offer.pickupPay.amountMinor).toBeGreaterThan(0);
  return id;
}
const bonus = async (id: string, kr: number) => ok((await staff()).tripCommand(id, "driver-bonus", { expectedVersion: await version(id), amount: { amountMinor: kr * 100, currency: "SEK" } }));
const move = async (id: string, ahead = 300, o: Booked = {}) => ok(asRider(`/trips/${id}/reschedule`, { quoteId: await quoteAt(minutes(ahead), o), expectedVersion: await version(id) }));
const keep = (id: string, yes: boolean, d = A) => ok(d.post(`/driver/reservations/${id}/keep`, { keep: yes }));
/** From held to in the ride; each step's money is the sum. */
async function ride(id: string, d = A) {
  const left = Math.floor(((await row(id)).scheduled_at!.getTime() - sim.clock.now.getTime()) / 60_000);
  await pass(Math.max(0, left - 25));
  if (((await row(id)).reservation as Json).held === true) await ok(d.post(`/driver/reservations/${id}/start`, {}));
  await drive(d, id, "driver_to_pickup");
  await pass(25);
  await drive(d, id, "in_trip");
}
/** To the end: what the column says, what the ledger says and what was paid. */
async function end(id: string, d = A) {
  await sim.advance(900);
  const t = await row(id);
  await d.moveTo(t.dropoff as { lat: number; lng: number });
  const now = await stored(id);
  await ok(d.command(id, "complete", t.payment_method === "cash" ? { cashCollected: { amountMinor: now.price + now.discount, currency: "SEK" } } : {}));
  const rows = await sim.db.selectFrom("earnings_entries").select(["kind", "amount_minor", "commission_minor"]).where("trip_id", "=", id).where("driver_id", "=", d.id).execute();
  const ledger = Number(rows.find((e) => e.kind === "trip")!.commission_minor);
  return { ...(await stored(id)), ledger, paid: Object.fromEntries(rows.map((e) => [e.kind, Number(e.amount_minor)]).sort()) };
}

describe("a booked ride a driver holds is moved", () => {
  for (const extra of [0, 50]) it(`${extra ? "N2 with a bonus from staff" : "N1 with pickup pay"}: Movera's part stays the sum, after the move, in the ride and at the end`, async () => {
    const id = await held();
    if (extra) await bonus(id, extra);
    const before = await money(id);
    expect(before).toMatchObject({ bonus: extra * 100 });
    expect(before.pickup).toBeGreaterThan(0);
    await move(id);
    expect.soft(await stored(id), "after the move").toMatchObject(before);
    await keep(id, true);
    expect.soft(await stored(id), "after his yes").toMatchObject(before);
    await ride(id);
    expect.soft(await stored(id), "in the ride").toMatchObject(before);
    const done = await end(id);
    expect(done.ledger).toBe(before.movera);
    expect(done.paid).toMatchObject({ trip: before.driver, pickup_pay: before.pickup });
    expect(done, "at the end").toMatchObject(before);
  });

  it("N3 taken from the list, without pickup pay: as it was", async () => {
    await online([A]);
    const id = await book(180);
    await ok(A.post(`/driver/reservations/${id}/accept`, {}));
    const before = await money(id);
    expect(before.pickup).toBe(0);
    await move(id);
    await keep(id, true);
    expect(await money(id)).toEqual(before);
    await ride(id);
    const done = await end(id);
    expect(done).toMatchObject({ ...before, ledger: before.movera });
  });

  it("N4 moved at another price: Movera's part follows the new price, with his own pickup pay and bonus", async () => {
    const id = await held();
    await bonus(id, 10);
    const before = await money(id);
    await move(id, 300, { dropoff: FAR });
    const after = await stored(id);
    expect(after.price).toBeGreaterThan(before.price);
    expect(after).toMatchObject({ pickup: before.pickup, bonus: 1000, movera: after.sum });
    await keep(id, true);
    await ride(id);
    const done = await end(id);
    expect(done).toMatchObject({ movera: after.sum, ledger: after.sum });
  });

  it("N5 moved and he says no: the ride goes back without his pickup pay, and the next driver's part is right", async () => {
    const id = await held();
    const before = await money(id);
    await move(id);
    await keep(id, false);
    expect(await money(id)).toEqual({ ...before, pickup: 0, movera: before.movera + before.pickup });
    await online([all[0]!]);
    await ok(all[0]!.post(`/driver/reservations/${id}/accept`, {}));
    await ride(id, all[0]!);
    const done = await end(id, all[0]!);
    expect(done).toMatchObject({ driver: before.driver, pickup: 0, movera: before.movera + before.pickup, ledger: before.movera + before.pickup });
  });

  it("N2b nobody has it yet and staff put a bonus on it: moved, the bonus stays in the sum", async () => {
    await online([]);
    const id = await book(180);
    await bonus(id, 20);
    const before = await money(id, "after the bonus");
    expect(before.bonus).toBe(2000);
    await move(id);
    expect(await stored(id)).toMatchObject(before);
    await online([A]);
    await ok(A.post(`/driver/reservations/${id}/accept`, {}));
    await money(id, "after the accept");
    await ride(id);
    const done = await end(id);
    expect(done.movera).toBe(done.sum);
    expect(done.ledger).toBe(done.sum);
  });
});

describe("N8 a card ride, N9 what is shown", () => {
  const amounts = (v: unknown, path = "", into: Record<string, number> = {}): Record<string, number> => {
    if (Array.isArray(v)) v.forEach((x, i) => amounts(x, `${path}[${(x as Json)?.code ?? (x as Json)?.kind ?? i}]`, into));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) amounts(x, `${path}.${k}`, into);
    else if (typeof v === "number" && path.endsWith(".amountMinor")) into[path] = v;
    return into;
  };
  async function whole(method: "cash" | "card", moved: boolean) {
    const id = await held({ method });
    await bonus(id, 15);
    if (moved) {
      await move(id, 300, { method });
      await keep(id, true);
    }
    const shown: Record<string, unknown> = {};
    const look = async (at: string) => {
      await staff();
      for (const [name, who, path] of [["driver", A, `/trips/${id}`], ["admin", owner, `/admin/trips/${id}`], ["rider", rider, `/trips/${id}`]] as const) shown[`${at} ${name}`] = amounts(await ok(who.get(path)));
    };
    await look("held");
    await ride(id);
    await look("in the ride");
    const day = async () => {
      await staff();
      const k = (await ok(owner.get("/admin/kpis?zoneIds=Z001"))).days[0] as Json;
      return Object.fromEntries(Object.entries(k).filter((e): e is [string, number] => typeof e[1] === "number"));
    };
    const paidBefore = [...F.paid.values()].reduce((a, b) => a + b, 0);
    const dayBefore = await day();
    const done = await end(id);
    await cardSweep(sim.db, sim.clock.now);
    const dayAfter = await day();
    await look("end");
    const list = (await ok(A.get("/driver/trips"))) as Json;
    shown["driver list"] = amounts((list.items as Json[]).find((t) => t.tripId === id));
    shown["day"] = Object.fromEntries(Object.entries(dayAfter).map(([k, v]) => [k, v - (dayBefore[k] ?? 0)]));
    const owed = await sql<{ n: string }>`SELECT coalesce(sum(amount_minor), 0) AS n FROM earnings_entries WHERE trip_id = ${id} AND driver_id = ${A.id}`.execute(sim.db);
    return { done, shown, captured: [...F.paid.values()].reduce((a, b) => a + b, 0) - paidBefore, owedToHim: Number(owed.rows[0]!.n) };
  }
  for (const method of ["cash", "card"] as const) it(`a ${method} ride moved and kept: every amount is the same as of one that was not moved`, async () => {
    const control = await whole(method, false);
    expect(control.done.movera).toBe(control.done.sum);
    expect(control.shown["day"], "the day's figures").toMatchObject({ commission: control.done.movera, pickupPay: control.done.pickup });
    if (method === "card") expect(control.captured).toBe(control.done.price);
    await sim.advance(3600);
    const moved = await whole(method, true);
    expect.soft({ captured: moved.captured, owedToHim: moved.owedToHim, paid: moved.done.paid }, "money that moves").toEqual({ captured: control.captured, owedToHim: control.owedToHim, paid: control.done.paid });
    expect(moved.shown).toEqual(control.shown);
    expect(moved.done).toEqual(control.done);
  });
});

describe("every other writer", () => {
  it("N6 an upgrade while searching on a ride with a bonus from staff", async () => {
    await online([]);
    const { tripId: id } = await rider.book();
    await bonus(id, 20);
    const before = await money(id, "after the bonus");
    const q = await ok(rider.post(`/trips/${id}/upgrade-quote`, { context: "cancel_sheet" }));
    await ok(rider.command(id, "upgrade", { upgradeQuoteId: q.upgradeQuoteId }));
    const after = await stored(id);
    expect(after.price).toBeGreaterThan(before.price);
    expect(after).toMatchObject({ bonus: 2000, movera: after.sum });
  });

  it("N7 booking, bonus, raise, route change, accept, staff's pay change, waiting, driver change, boarding, the end: the sum after each", async () => {
    await online([]);
    const { tripId: id } = await rider.book({ dropoff: FAR });
    await money(id, "booked");
    await bonus(id, 20);
    await money(id, "bonus while searching");
    await ok(rider.command(id, "raise-price", { increase: { amountMinor: 2000, currency: "SEK" } }));
    await money(id, "raise");
    const route = async (dropoff: Json, d?: Driver) => {
      const v = await version(id);
      const q = await ok(rider.post(`/trips/${id}/route-quote`, { expectedVersion: v, dropoff, stops: [] }));
      const p = await ok(rider.send("PATCH", `/trips/${id}`, { expectedVersion: v, routeQuoteId: q.routeQuoteId }));
      if (d) await ok(d.command(id, "route-change/accept", { changeId: p.routeChange.changeId }));
    };
    await route(PLACES.medborgar);
    await money(id, "route while searching");
    await online([A]);
    await take(id, A);
    expect((await money(id, "accept")).pickup).toBeGreaterThan(0);
    await bonus(id, 5);
    await money(id, "bonus with a driver");
    await route(NEAR, A);
    const m = await money(id, "route with a driver");
    const adjust = async (body: Json) => ok((await staff()).tripCommand(id, "adjust", { expectedVersion: await version(id), reason: "check", ...body }));
    await adjust({ driverPay: { amountMinor: m.driver + m.pickup + m.bonus + 2500, currency: "SEK" } });
    await money(id, "staff's pay change");
    await drive(A, id, "arrived");
    await sim.advance(600);
    await adjust({ waitingSeconds: 300 });
    await money(id, "staff's waiting");
    await ok(A.command(id, "cancel", { reasonCode: "rider_not_at_pickup" }));
    await money(id, "driver change");
    await online([all[0]!]);
    await take(id, all[0]!);
    await money(id, "the next driver");
    await drive(all[0]!, id, "in_trip");
    await money(id, "in the ride");
    await route(PLACES.medborgar, all[0]!);
    await money(id, "route in the ride");
    const done = await end(id, all[0]!);
    expect(done.movera).toBe(done.sum);
    expect(done.ledger).toBe(done.sum);
  });
});

describe("a promotion on a moved ride", () => {
  beforeAll(async () => {
    const document = JSON.stringify({ promotions: { enabled: true }, moveraCredit: { enabled: true } });
    await sql`
      INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by) VALUES ('country_rules', 'standard-SE', 1, ${document}, now(), NULL)
      ON CONFLICT (doc, zone_id) DO UPDATE SET document = config_live.document || ${document}::jsonb`.execute(sim.db);
    forgetLiveDocuments();
    await staff();
    await ok(owner.get("/admin/promotions/cards"));
    const made = await ok(owner.post("/admin/promotions", { country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", names: { sv: "Test", en: "Test", fr: "Test" }, texts: { sv: "50 %", en: "50 %", fr: "50 %" }, audience: "everyone", percentOff: 50, capMinor: 9000, ridesPerRider: 100, budgetMinor: 1_000_000, startsLocal: "2026-10-01T00:00", endsLocal: "2026-12-31T00:00", cardId: PLACEHOLDER_CARD_ID }));
    await ok(owner.post(`/admin/promotions/${made.promotionId}/start`, { expectedVersion: made.version }));
  });
  const run = async (method: "cash" | "card", how: "not moved" | "moved" | "stored wrong") => {
    const id = await held({ method });
    await bonus(id, 15);
    expect((await stored(id)).discount, "setup: a discount").toBeLessThan(0);
    if (how === "moved") {
      await move(id, 300, { method });
      await keep(id, true);
    }
    // As a ride that was moved before the repair has it: without his pickup pay and bonus.
    if (how === "stored wrong") await sim.db.updateTable("trips").set((eb) => ({ commission_minor: eb("commission_minor", "+", String(1500 + 810)) })).where("trip_id", "=", id).execute();
    await ride(id);
    const boarded = await stored(id);
    const before = [...F.paid.values()].reduce((a, b) => a + b, 0);
    const done = await end(id);
    await cardSweep(sim.db, sim.clock.now);
    return { boarded, ...done, credit: Number((await row(id)).movera_credit_minor), captured: [...F.paid.values()].reduce((a, b) => a + b, 0) - before };
  };
  for (const method of ["cash", "card"] as const) {
    it(`N11 ${method}: Movera's discount stays within Movera's real part, the same as on a ride that was not moved`, async () => {
      const control = await run(method, "not moved");
      expect(control.discount, "setup: the limit is reached").toBe(-control.sum);
      // N13: a ride that was not moved, to the smallest unit as before.
      expect(control).toMatchObject({ price: 11000, driver: 8019, pickup: 810, bonus: 1500, movera: 671, ledger: 671, discount: -671, ...(method === "cash" ? { credit: 671, captured: 0 } : { credit: 0, captured: 10329 }) });
      expect(control.boarded).toMatchObject({ movera: 671, discount: -671 });
      await sim.advance(3600);
      expect(await run(method, "moved")).toEqual(control);
    });

    it(`N12 ${method}: a ride stored wrong before: right from the moment she boards, the same as on a ride that was not moved`, async () => {
      const control = await run(method, "not moved");
      await sim.advance(3600);
      expect(await run(method, "stored wrong")).toEqual(control);
    });
  }

  it("N14 a ride without a promotion stored wrong before: the stored part is right from boarding on, nothing else moves", async () => {
    await sql`UPDATE config_live SET document = document || '{"promotions": {"enabled": false}}'::jsonb WHERE doc = 'country_rules'`.execute(sim.db);
    forgetLiveDocuments();
    const id = await held();
    const before = await money(id);
    await sim.db.updateTable("trips").set({ commission_minor: before.movera + before.pickup }).where("trip_id", "=", id).execute();
    await ride(id);
    expect(await money(id, "boarded")).toEqual(before);
    expect(await end(id)).toMatchObject({ ...before, ledger: before.movera });
  });
});
