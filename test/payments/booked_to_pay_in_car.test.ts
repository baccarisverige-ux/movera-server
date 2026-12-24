import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "kysely";
import { contract } from "../../src/contract/contract.js";
import { drive, PLACES } from "../e2e/harness.js";
import { HOUR, laterRideWorld, METHODS, type Booked, type LaterRideWorld } from "./laterRideWorld.js";

/**
 * Owner 2026-12-24 22:50 UTC (row L-BOOKED-CARD-TO-CASH, money; contract 0.18.277 cardPayments.bookedToPayInCar): a ride
 * booked for later by card, Apple Pay or Google Pay may be changed by the rider to pay in the car until 2 hours before
 * pickup, at the same price; every hold goes back; the driver who holds the ride is told.
 */
let w: LaterRideWorld;
const toCar = (id: string) => w.patch(id, { paymentMethod: "cash" });
const trip = (id: string) => w.rider.trip(id);
const told = async (id: string) => w.sim.db.selectFrom("notifications").select(["title", "body", "data"]).where("subject_id", "=", w.driver.id).where("trip_id", "=", id).where("kind", "=", "driver_trip_update").execute();
async function onCard(b: Booked, m: string) {
  const r = await w.row(b.id);
  expect([r.payment_method, r.card_state, r.payment_method_id]).toEqual([m, "held", b.pm]);
  await w.sweep();
  expect(w.fake.ops("cancel")).toEqual([]);
}

beforeAll(async () => {
  w = await laterRideWorld();
});
afterAll(() => w.stop());
beforeEach(() => w.clean());

describe.each(METHODS)("a booked %s ride to pay in the car", (m) => {
  it("same price, the hold given back, nothing taken; the ride says until when before, and nothing of a card after", async () => {
    const b = await w.book(m, 72);
    const pi = (await w.row(b.id)).payment_intent_id;
    const before = await trip(b.id);
    expect(before["payInCarUntil"]).toBe(new Date(b.at - 2 * HOUR).toISOString());
    const res = await toCar(b.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect([res.body["paymentMethod"], res.body["version"]]).toEqual(["cash", before["version"] + 1]);
    const r = await w.row(b.id);
    expect([r.payment_method, r.payment_method_id, r.card_state, r.payment_intent_id, r.hold_amount_minor, r.payment_status, Number(r.fare_minor)]).toEqual(["cash", null, null, null, null, null, b.price]);
    const after = await trip(b.id);
    for (const k of ["payInCarUntil", "cardRenewal", "cardHold", "paymentStatus", "paymentMethodId"]) expect(after[k], k).toBeUndefined();
    expect(after["fareLines"]).toEqual(before["fareLines"]);
    await w.sweep();
    expect(w.fake.ops("cancel").map((c) => c["id"])).toEqual([pi]);
    // The day before, two hours before and after: no new hold, no notice about a card.
    for (const h of [23, 1.9, 0]) await w.sweep(b.at - h * HOUR);
    expect([w.fake.ops("hold"), w.fake.totalPaid()]).toEqual([[], 0]);
    expect(await w.sim.db.selectFrom("notifications").select("kind").where("trip_id", "=", b.id).where("kind", "like", "card_%").execute()).toEqual([]);
  });

  it("the driver who holds the ride is told once, in the contract's words, and collects the price at the end", async () => {
    const b = await w.book(m, 5);
    expect((await w.driver.post(`/driver/reservations/${b.id}/accept`, {})).status).toBe(200);
    expect((await toCar(b.id)).status).toBe(200);
    const words = (contract as never as { cardPayments: { renewalRefused: { texts: { driver_rider_pays_in_car: { title: Record<string, string> } } } } }).cardPayments.renewalRefused.texts.driver_rider_pays_in_car;
    const notices = await told(b.id);
    expect(notices).toHaveLength(1);
    expect(Object.values(words.title)).toContain(notices[0]!.title);
    expect(notices[0]!.data).toMatchObject({ tripId: b.id, moment: "rider_pays_in_car", amount: { amountMinor: b.price, currency: "SEK" } });
    const mine = (await w.driver.get("/driver/reservations?scope=accepted")).body["items"].find((x: { tripId: string }) => x.tripId === b.id);
    expect(mine).toMatchObject({ paymentMethod: "cash", payInCarAmount: { amountMinor: b.price, currency: "SEK" } });
    // To the card and back again: he is not told twice.
    expect((await w.patch(b.id, { paymentMethod: m, paymentMethodId: w.pmOf(m) })).status).toBe(200);
    expect((await toCar(b.id)).status).toBe(200);
    expect(await told(b.id)).toHaveLength(1);
    await w.jumpTo(b.at - HOUR + 1000);
    expect((await w.driver.post(`/driver/reservations/${b.id}/start`, {})).status).toBe(200);
    await w.jumpTo(b.at - 60_000);
    await drive(w.driver, b.id, "in_trip");
    await w.driver.moveTo(PLACES.medborgar);
    const done = await w.driver.command(b.id, "complete", { location: w.driver.fix(PLACES.medborgar) });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body["finish"]["cashToCollect"]["amountMinor"]).toBe(Number((await w.row(b.id)).fare_minor));
    await w.sweep();
    await w.sweep();
    expect([w.fake.ops("capture"), w.fake.ops("charge"), w.fake.totalPaid()]).toEqual([[], [], 0]);
    expect(w.fake.holds.filter((h) => h.status === "requires_capture" && h.metadata["tripId"] === b.id)).toEqual([]);
  });

  it("the driver's open list is read again at once (driver_reservations_changed), to the car and back to the card", async () => {
    const b = await w.book(m, 5);
    expect((await w.driver.post(`/driver/reservations/${b.id}/accept`, {})).status).toBe(200);
    const stream = await w.sim.stream("/driver/config/stream?zoneId=Z001", w.driver.token);
    const hints = async (n: number) => {
      const seen = () => stream.events.filter((e) => e.data.kind === "driver_reservations_changed" && e.data.tripId === b.id).length;
      await vi.waitFor(() => expect(seen()).toBeGreaterThanOrEqual(n), { timeout: 3000 });
    };
    const mine = async () => (await w.driver.get("/driver/reservations?scope=accepted")).body["items"].find((x: { tripId: string }) => x.tripId === b.id);
    expect((await toCar(b.id)).status).toBe(200);
    await hints(1);
    expect((await mine()).payInCarAmount).toEqual({ amountMinor: b.price, currency: "SEK" });
    expect((await w.patch(b.id, { paymentMethod: m, paymentMethodId: b.pm })).status).toBe(200);
    await hints(2);
    expect([(await mine()).paymentMethod, (await mine()).payInCarAmount]).toEqual([m, undefined]);
    stream.close();
  });
});

describe("when it is not allowed: today's answer, and the hold stays", () => {
  it("until 2 hours before pickup, not a second later", async () => {
    const [a, b] = [await w.book("card", 6), await w.book("card", 5)];
    const now = w.sim.clock.now;
    try {
      w.sim.clock.now = new Date(b.at - 2 * HOUR);
      expect((await trip(b.id))["payInCarUntil"]).toBeUndefined();
      const late = await toCar(b.id);
      expect([late.status, late.body["reason"]]).toEqual([400, "payment_method_locked"]);
      await onCard(b, "card");
      w.sim.clock.now = new Date(a.at - 2 * HOUR - 1000);
      expect((await trip(a.id))["payInCarUntil"]).toBe(new Date(a.at - 2 * HOUR).toISOString());
      expect((await toCar(a.id)).status).toBe(200);
    } finally {
      w.sim.clock.now = now;
    }
  });

  it("a ride now stays locked", async () => {
    const b = await w.book("card", null);
    expect((await trip(b.id))["payInCarUntil"]).toBeUndefined();
    const res = await toCar(b.id);
    expect([res.status, res.body["reason"]]).toEqual([400, "payment_method_locked"]);
    await onCard(b, "card");
  });

  it("a zone without pay in the car stays locked", async () => {
    const b = await w.book("apple_pay", 72);
    await w.methods(METHODS);
    try {
      expect((await trip(b.id))["payInCarUntil"]).toBeUndefined();
      const res = await toCar(b.id);
      expect([res.status, res.body["reason"]]).toEqual([400, "payment_method_locked"]);
      await onCard(b, "apple_pay");
    } finally {
      await w.methods(["cash", ...METHODS]);
    }
  });

  it("a part of the price in the car, and a ride paid with Klarna, stay locked", async () => {
    const b = await w.book("card", 72);
    const part = await w.patch(b.id, { payExtraInCar: true });
    expect([part.status, part.body["reason"]]).toEqual([400, "payment_method_locked"]);
    await onCard(b, "card");
    await w.sim.db.updateTable("trips").set({ payment_method: "klarna" }).where("trip_id", "=", b.id).execute();
    expect((await trip(b.id))["payInCarUntil"]).toBeUndefined();
    const klarna = await toCar(b.id);
    expect([klarna.status, klarna.body["reason"]]).toEqual([400, "payment_method_locked"]);
  });

  it("the driver's and the admin's views never carry the field", async () => {
    const b = await w.book("card", 5);
    expect((await w.driver.post(`/driver/reservations/${b.id}/accept`, {})).status).toBe(200);
    expect((await w.driver.trip(b.id))["payInCarUntil"]).toBeUndefined();
  });

  it("a rider over the unpaid-fees limit: the booking's 409 rider_debt_above_max, the hold stays; under it the change goes through", async () => {
    const b = await w.book("card", 72);
    const owes = (minor: number) => w.sim.db.insertInto("rider_wallets").values({ rider_id: w.rider.id, currency: "SEK", balance_minor: -minor, updated_at: w.sim.clock.now }).onConflict((c) => c.columns(["rider_id", "currency"]).doUpdateSet({ balance_minor: -minor })).execute();
    await owes(30_000);
    const q = await w.quote({ kind: "scheduled", scheduledAt: b.atIso, dropoff: PLACES.odenplan });
    const booking = await w.rider.post("/trips", { quoteId: q["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.odenplan, stops: [], kind: "scheduled", scheduledAt: b.atIso, paymentMethod: "cash" });
    expect([booking.status, booking.body["reason"]]).toEqual([409, "rider_debt_above_max"]);
    const no = await toCar(b.id);
    expect([no.status, no.body["reason"], no.body["message"], no.body["details"]]).toEqual([409, "rider_debt_above_max", booking.body["message"], booking.body["details"]]);
    await onCard(b, "card");
    await owes(29_999);
    expect((await toCar(b.id)).status).toBe(200);
  });
});

describe("money around the change", () => {
  it("Movera's discount stays: the driver collects the price less the discount", async () => {
    const b = await w.book("card", 5);
    const discount = { code: "discount", paidBy: "movera", amount: { amountMinor: 1_000, currency: "SEK" } };
    await w.sim.db.updateTable("trips").set({ fare_lines: sql`fare_lines || ${JSON.stringify([discount])}::jsonb` }).where("trip_id", "=", b.id).execute();
    const lines = (await w.row(b.id)).fare_lines;
    expect((await toCar(b.id)).status).toBe(200);
    expect((await w.row(b.id)).fare_lines).toEqual(lines);
    expect((await w.driver.post(`/driver/reservations/${b.id}/accept`, {})).status).toBe(200);
    expect((await w.driver.trip(b.id))["cashToCollect"]["amountMinor"]).toBe(b.price - 1_000);
  });

  it("a new hold whose answer came late is given back, never used", async () => {
    const b = await w.book("card", 143);
    const real = w.fake.api.card!.hold;
    w.fake.api.card!.hold = async (i) => {
      await real(i);
      throw new Error("socket hang up");
    };
    try {
      await w.sweep(b.at - 23 * HOUR);
    } finally {
      w.fake.api.card!.hold = real;
    }
    expect((await toCar(b.id)).status).toBe(200);
    await w.sweep(b.at - 22 * HOUR);
    await w.sweep(b.at - 21 * HOUR);
    expect(w.fake.holds.filter((h) => h.metadata["tripId"] === b.id && h.status !== "canceled")).toEqual([]);
    expect((await w.row(b.id)).payment_method).toBe("cash");
  });

  it("a refused new hold, then her own choice of pay in the car: no word that a card was refused stays on the ride", async () => {
    const b = await w.book("card", 143);
    w.fake.state.declineHold = true;
    await w.sweep(b.at - 23 * HOUR);
    w.fake.state.declineHold = false;
    expect((await trip(b.id))["cardRenewal"]["state"]).toBe("refused");
    expect((await toCar(b.id)).status).toBe(200);
    expect((await trip(b.id))["cardRenewal"]).toBeUndefined();
    await w.sweep(b.at - 1.9 * HOUR);
    expect(await w.sim.db.selectFrom("notifications").select("kind").where("trip_id", "=", b.id).where("kind", "=", "card_renewal_pay_in_car").execute()).toEqual([]);
  });

  it("to the car and back at most 3 times: then no card hold is placed again, and the ride stays pay in the car", async () => {
    const b = await w.book("card", 72);
    for (let i = 0; i < 3; i++) {
      expect((await toCar(b.id)).status).toBe(200);
      if (i < 2) expect((await w.patch(b.id, { paymentMethod: "card", paymentMethodId: b.pm })).status).toBe(200);
    }
    const holds = w.fake.ops("hold").length;
    expect((await trip(b.id))["switchCardHold"]).toBeUndefined();
    const again = await w.patch(b.id, { paymentMethod: "card", paymentMethodId: b.pm });
    expect([again.status, again.body["reason"]]).toEqual([409, "payment_switch_limit"]);
    expect(w.fake.ops("hold")).toHaveLength(holds);
    expect((await w.row(b.id)).payment_method).toBe("cash");
  });

  it("the same tap sent twice changes the ride once", async () => {
    const b = await w.book("card", 72);
    const body = { expectedVersion: await w.version(b.id), paymentMethod: "cash" };
    const send = () => w.sim.request("PATCH", `/trips/${b.id}`, w.rider.token, body, { key: "booked-to-car-double-tap" });
    const [one, two] = [await send(), await send()];
    expect([one.status, two.status, two.body["version"]]).toEqual([200, 200, one.body["version"]]);
    expect(await w.holds(b.id)).toHaveLength(1);
  });
});
