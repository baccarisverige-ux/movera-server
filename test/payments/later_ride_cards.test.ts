import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { setLaterRideCards } from "../../src/payments/cardZone.js";
import { drive, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * Owner 2026-12-24 22:50 UTC: rides booked for later take card, Apple Pay and Google Pay. Every step of a REAL booked ride
 * through the API with each of the three, with the opening on (setLaterRideCards). A Stripe stand-in: it does not prove
 * what a real bank answers.
 */
const HOUR = 3_600_000;
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let other: Rider;
let driver: Driver;
let owner: Admin;
const METHODS = ["card", "apple_pay", "google_pay"] as const;
type Method = (typeof METHODS)[number];
let n = 0;
/** Card: her saved one. Wallet: a new one-time pm_ of the sheet each time. */
const pmOf = (m: Method, who: Rider = rider) => (m === "card" ? `pm_card__${who.id}` : `pm_unattached_${m === "apple_pay" ? "apple" : "google"}_${++n}`);
const plus20 = (x: number) => Math.ceil((x * 120) / 100);
const row = (id: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const sweep = (d: Date = sim.clock.now) => cardSweep(sim.db, d);
async function jumpTo(at: number) {
  sim.clock.now = new Date(at);
  await driver.heartbeat();
  await sim.tick();
}
async function ask(m: Method, hours: number, more: Json = {}, pm = pmOf(m), dropoff: Json = PLACES.medborgar, who: Rider = rider, atIso?: string) {
  const at = atIso ?? new Date(sim.clock.now.getTime() + hours * HOUR).toISOString();
  const q = (await who.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at, dropoff })).body["quotes"][0] as Json;
  const body = { quoteId: q["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: m, paymentMethodId: pm, ...more };
  return { res: await who.post("/trips", body), at, pm, q, body };
}
async function book(m: Method, hours: number, more: Json = {}) {
  const b = await ask(m, hours, more);
  expect(b.res.status, JSON.stringify(b.res.body)).toBe(201);
  return { id: b.res.body["tripId"] as string, at: Date.parse(b.at), atIso: b.at, pm: b.pm, price: Number(b.q["total"]["amountMinor"]), quoteId: b.q["quoteId"] as string };
}
async function toArrived(b: { id: string; at: number }) {
  expect((await driver.post(`/driver/reservations/${b.id}/accept`, {})).status).toBe(200);
  await jumpTo(b.at - HOUR + 1000);
  const s = await driver.post(`/driver/reservations/${b.id}/start`, {});
  expect(s.status, JSON.stringify(s.body)).toBe(200);
  await jumpTo(b.at - 2 * 60_000);
  const a = await driver.command(b.id, "arrive", { location: driver.fix(PLACES.sergels) });
  expect(a.status, JSON.stringify(a.body)).toBe(200);
  return a.body;
}

beforeAll(async () => {
  setLaterRideCards(true);
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  other = await sim.rider(1);
  driver = await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", ...METHODS], cardPayments: { on: true, holdPercent: 20 } }));
  for (const r of [rider, other]) expect((await r.post("/rider/cards", { paymentMethodId: `pm_card__${r.id}`, consent: true })).status).toBe(201);
});
afterAll(async () => {
  setLaterRideCards(false);
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: null }).where("ended_at", "is", null).execute();
  await sim.db.updateTable("drivers").set({ online_status: "online" }).execute();
  for (const t of ["card_job_failures", "card_attempt_failures", "card_attempt_blocks", "rider_fees"] as const) await sim.db.deleteFrom(t).execute();
});

describe.each(METHODS)("%s, a ride booked for later", (m) => {
  it("booked 6 days ahead, held, held anew a day before, driven, taken once, refunded to the same payment", async () => {
    const b = await book(m, 143);
    const first = await row(b.id);
    expect(fake.ops("hold")).toHaveLength(1);
    expect(fake.ops("hold")[0]).toMatchObject({ amountMinor: plus20(b.price), paymentMethodId: b.pm });
    expect(fake.ops("hold")[0]!["offSession"]).toBeUndefined();
    await sweep(new Date(b.at - 30 * HOUR));
    expect(fake.ops("hold"), "not before 24 h").toHaveLength(1);
    await jumpTo(b.at - 23 * HOUR);
    await sweep();
    expect(fake.ops("hold")).toHaveLength(2);
    expect(fake.ops("hold")[1]).toMatchObject({ amountMinor: plus20(b.price), paymentMethodId: b.pm, offSession: true });
    const held = await row(b.id);
    expect(held.payment_intent_id).not.toBe(first.payment_intent_id);
    expect(fake.ops("cancel").map((c) => c["id"])).toEqual([first.payment_intent_id]);
    await toArrived(b);
    await drive(driver, b.id, "in_trip");
    const seen = await driver.trip(b.id);
    expect(seen["cashToCollect"]?.["amountMinor"] ?? 0).toBe(0);
    await driver.moveTo(PLACES.medborgar);
    const done = await driver.command(b.id, "complete", { location: driver.fix(PLACES.medborgar) });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    await sweep();
    await sweep();
    const end = await row(b.id);
    expect(fake.ops("capture")).toEqual([expect.objectContaining({ paymentIntentId: held.payment_intent_id, amountMinor: Number(end.fare_minor) })]);
    expect(fake.ops("charge")).toEqual([]);
    expect(fake.totalPaid()).toBe(Number(end.fare_minor));
    owner = await sim.admin("super");
    const back = await owner.post(`/admin/trips/${b.id}/refund`, { amount: { amountMinor: 5000, currency: "SEK" }, reason: "test", expectedVersion: end.version });
    expect(back.status, JSON.stringify(back.body)).toBe(201);
    await sweep();
    await sweep();
    expect(fake.refunds).toEqual([expect.objectContaining({ paymentIntentId: held.payment_intent_id, amountMinor: 5000 })]);
  });

  it("cancelled free by the rider: the hold is given back, nothing taken", async () => {
    const b = await book(m, 100);
    const c = await rider.command(b.id, "cancel", { reasonCode: "plans_changed" });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    await sweep();
    expect(fake.ops("cancel").map((x) => x["id"])).toEqual([(await row(b.id)).payment_intent_id]);
    expect(fake.totalPaid()).toBe(0);
    expect((await row(b.id)).card_state).toBe("released");
  });

  it("cancelled late with a fee: only the fee is taken from the hold", async () => {
    const b = await book(m, 3);
    const arrived = await toArrived(b);
    await jumpTo(Date.parse(arrived["waiting"]["freeUntil"]) + 60_000);
    const c = await rider.command(b.id, "cancel", { reasonCode: "plans_changed" });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    const fee = Number(c.body["cancellation"]["fee"]["amountMinor"]);
    expect(fee).toBeGreaterThan(0);
    await sweep();
    expect(fake.ops("capture")).toEqual([expect.objectContaining({ amountMinor: fee })]);
    expect(fake.totalPaid()).toBe(fee);
  });

  it("3-D Secure at booking: 402, nothing booked; the repeat (a new price, as the app does) books on the checked hold", async () => {
    fake.state.holdStatus = "requires_action";
    const one = await ask(m, 72);
    expect([one.res.status, one.res.body["reason"]]).toEqual([402, "payment_action_required"]);
    const pi = String((one.res.body["details"] as string[])[0]).replace("paymentIntentId:", "");
    fake.state.holdStatus = "requires_capture";
    fake.confirm3ds(pi);
    const two = await ask(m, 72, {}, pi, PLACES.medborgar, rider, one.at);
    expect(two.res.status, JSON.stringify(two.res.body)).toBe(201);
    const r = await row(two.res.body["tripId"]);
    expect([r.payment_intent_id, r.payment_method_id, r.payment_method]).toEqual([pi, one.pm, m]);
    expect(fake.ops("hold")).toHaveLength(1);
  });

  it("the bank wants a check at the new hold: told, the rider confirms (3-D Secure), the ride stays on it", async () => {
    const b = await book(m, 143);
    await jumpTo(b.at - 23 * HOUR);
    fake.state.declineHold = true;
    fake.state.holdDeclineCode = "authentication_required";
    await sweep();
    fake.state.declineHold = false;
    expect((await rider.trip(b.id))["cardRenewal"]["state"]).toBe("confirm_needed");
    // The app: a card = the same card; a wallet = its sheet again (a new pm_).
    const pm = m === "card" ? b.pm : pmOf(m);
    const send = async (id: string) => rider.send("PATCH", `/trips/${b.id}`, { expectedVersion: (await rider.trip(b.id))["version"], paymentMethod: m, paymentMethodId: id });
    fake.state.holdStatus = "requires_action";
    const ask1 = await send(pm);
    expect([ask1.status, ask1.body["reason"]], JSON.stringify(ask1.body)).toEqual([402, "payment_action_required"]);
    const pi = String((ask1.body["details"] as string[])[0]).replace("paymentIntentId:", "");
    fake.state.holdStatus = "requires_capture";
    fake.confirm3ds(pi);
    const ok = await send(pi);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await row(b.id)).payment_intent_id).toBe(pi);
    expect((await rider.trip(b.id))["cardRenewal"]).toBeUndefined();
    await sweep(new Date(b.at - 1.9 * HOUR));
    expect((await row(b.id)).payment_method).toBe(m);
  });

  it("the new hold is refused: another method of each kind holds the ride", async () => {
    for (const to of METHODS) {
      const b = await book(m, 143);
      await jumpTo(b.at - 23 * HOUR);
      fake.state.declineHold = true;
      await sweep();
      fake.state.declineHold = false;
      expect((await rider.trip(b.id))["cardRenewal"]["state"]).toBe("refused");
      const res = await rider.send("PATCH", `/trips/${b.id}`, { expectedVersion: (await rider.trip(b.id))["version"], paymentMethod: to, paymentMethodId: pmOf(to) });
      expect(res.status, `${m} -> ${to} ${JSON.stringify(res.body)}`).toBe(200);
      expect((await rider.trip(b.id))["cardRenewal"]).toBeUndefined();
      await rider.command(b.id, "cancel", { reasonCode: "plans_changed" });
    }
  });

  it("the new hold's answer is lost: found again, one hold, the old one given back", async () => {
    const b = await book(m, 143);
    const old = (await row(b.id)).payment_intent_id!;
    const at = b.at - 23 * HOUR;
    let lost = true;
    const real = fake.api.card!.hold;
    fake.api.card!.hold = async (i) => {
      const r = await real(i);
      if (lost) { lost = false; throw new Error("socket hang up"); }
      return r;
    };
    try {
      await sweep(new Date(at));
      expect((await row(b.id)).payment_intent_id).toBe(old);
      await sweep(new Date(at + HOUR));
      await sweep(new Date(at + 2 * HOUR));
    } finally {
      fake.api.card!.hold = real;
    }
    const r = await row(b.id);
    expect(r.payment_intent_id).not.toBe(old);
    expect(fake.holds.filter((h) => h.metadata["tripId"] === b.id && h.status === "requires_capture").map((h) => h.id)).toEqual([r.payment_intent_id]);
    expect(fake.ops("cancel").map((c) => c["id"])).toContain(old);
  });

  it("no answer at booking from the company: 503, nothing booked", async () => {
    fake.state.probe = async () => { throw new Error("timeout"); };
    const r = await ask(m, 72);
    expect([r.res.status, r.res.body["reason"]]).toEqual([503, "payments_unavailable"]);
  });

  it("another time, later: the new hold is made a day before the NEW time", async () => {
    const b = await book(m, 72);
    const later = new Date(b.at + 60 * HOUR);
    const q = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: later.toISOString() })).body["quotes"][0] as Json;
    const res = await rider.post(`/trips/${b.id}/reschedule`, { quoteId: q["quoteId"], expectedVersion: (await rider.trip(b.id))["version"] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await sweep(new Date(b.at - 23 * HOUR));
    expect(fake.ops("hold"), "not at the old time").toHaveLength(1);
    await sweep(new Date(later.getTime() - 23 * HOUR));
    expect(fake.ops("hold")).toHaveLength(2);
  });

  it("two rides, one more car with its own payment, and a repeat that books nothing", async () => {
    const one = await ask(m, 72);
    expect(one.res.status).toBe(201);
    const pmAgain = pmOf(m);
    const again = await ask(m, 72, {}, pmAgain, PLACES.medborgar, rider, one.at);
    expect(again.res.status).toBe(200);
    expect(again.res.body["tripId"]).toBe(one.res.body["tripId"]);
    expect(fake.ops("hold")).toHaveLength(1);
    const more = await ask(m, 72, { anotherCar: true }, pmAgain, PLACES.medborgar, rider, one.at);
    expect(more.res.status, JSON.stringify(more.res.body)).toBe(201);
    expect(fake.ops("hold")).toHaveLength(2);
    const [a, b] = [await row(one.res.body["tripId"]), await row(more.res.body["tripId"])];
    expect(a.payment_intent_id).not.toBe(b.payment_intent_id);
    expect([a.payment_method_id, b.payment_method_id]).toEqual([one.pm, pmAgain]);
    await rider.command(a.trip_id, "cancel", { reasonCode: "plans_changed" });
    await sweep();
    expect((await row(b.trip_id)).card_state).toBe("held");
    expect(fake.ops("cancel").map((x) => x["id"])).toEqual([a.payment_intent_id]);
  });

  it("one more car, the bank wants its own check for the second", async () => {
    const one = await ask(m, 72);
    fake.state.holdStatus = "requires_action";
    const pm = pmOf(m);
    const more = await ask(m, 72, { anotherCar: true }, pm, PLACES.medborgar, rider, one.at);
    expect([more.res.status, more.res.body["reason"]]).toEqual([402, "payment_action_required"]);
    const pi = String((more.res.body["details"] as string[])[0]).replace("paymentIntentId:", "");
    fake.state.holdStatus = "requires_capture";
    fake.confirm3ds(pi);
    const done = await ask(m, 72, { anotherCar: true }, pi, PLACES.medborgar, rider, one.at);
    expect(done.res.status, JSON.stringify(done.res.body)).toBe(201);
    expect((await row(done.res.body["tripId"])).payment_intent_id).toBe(pi);
  });

  it("cancelled free after the first hold ran out: nothing taken", async () => {
    const b = await book(m, 143);
    await jumpTo(b.at - 22 * HOUR);
    expect((await row(b.id)).hold_expires_at!.getTime()).toBeLessThan(sim.clock.now.getTime());
    fake.holds.find((h) => h.id === fake.holds.at(-1)!.id)!.status = "canceled";
    await rider.command(b.id, "cancel", { reasonCode: "plans_changed" });
    await sweep();
    expect(fake.totalPaid()).toBe(0);
    expect((await row(b.id)).card_state).toBe("released");
  });

  it("the new hold is refused and nothing else is chosen: paid in the car 2 h before, same price; the late hold is never taken", async () => {
    const b = await book(m, 143);
    await jumpTo(b.at - 23 * HOUR);
    fake.state.declineHold = true;
    await sweep();
    await sweep(new Date(b.at - 1.9 * HOUR));
    const r = await row(b.id);
    expect([r.payment_method, r.payment_method_id, r.card_state, Number(r.fare_minor), r.ended_at]).toEqual(["cash", null, null, b.price, null]);
    expect((await rider.trip(b.id))["cardRenewal"]["state"]).toBe("moved_to_pay_in_car");
    expect(fake.totalPaid()).toBe(0);
  });

  it("the rider is blocked: the ride is cancelled, the hold given back, nothing taken", async () => {
    const b = await book(m, 12);
    const pi = (await row(b.id)).payment_intent_id;
    owner = await sim.admin("super");
    const seen = await sim.db.selectFrom("riders").select("version").where("rider_id", "=", rider.id).executeTakeFirstOrThrow();
    const res = await owner.post(`/admin/riders/${rider.id}/moderation`, { level: "banned", reason: "Rules", expectedVersion: seen.version });
    try {
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      // Cancelled when its search would start (reservations/blockedRider.ts).
      await jumpTo(Date.parse(((await row(b.id)).reservation as { dispatchAt: string }).dispatchAt) + 1000);
      await sweep();
      const r = await row(b.id);
      expect(r.status).toBe("cancelled_by_system");
      expect(r.card_state).toBe("released");
      expect(fake.ops("cancel").map((c) => c["id"])).toEqual([pi]);
      expect(fake.totalPaid()).toBe(0);
    } finally {
      await sim.db.updateTable("riders").set({ status: "active", moderation_level: "none", moderation_until: null }).where("rider_id", "=", rider.id).execute();
    }
  });

  it("booked in the car, moved to it later", async () => {
    const at = new Date(sim.clock.now.getTime() + 72 * HOUR).toISOString();
    const q = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at })).body["quotes"][0] as Json;
    const made = await rider.post("/trips", { quoteId: q["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "cash" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const id = made.body["tripId"] as string;
    // The amount is told before the switch, as for a ride now.
    expect((await rider.trip(id))["switchCardHold"]).toEqual({ amount: { amountMinor: plus20(q["total"]["amountMinor"]), currency: "SEK" } });
    const res = await rider.send("PATCH", `/trips/${id}`, { expectedVersion: (await rider.trip(id))["version"], paymentMethod: m, paymentMethodId: pmOf(m) });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await row(id)).card_state).toBe("held");
  });
});
