import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { cardFake } from "../payments/cardFake.js";
import { PLACES, Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";

/**
 * A later ride booked twice after a lost answer: the app asks a new price and books again, with a new key. The same
 * ride (pickup time, pickup, drop-off, stops, car type, guest name) as one booked in the last 2 minutes and still open
 * is answered with that first ride. No refusal, no second ride, no second hold.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider, other: Rider;
let owner: Admin;
const FAR = { address: "Bromma", lat: 59.3544, lng: 17.9415 };
const STOP = { address: "Slussen", lat: 59.3195, lng: 18.0723 };
const at = (minutes: number) => new Date(sim.clock.now.getTime() + minutes * 60_000).toISOString();
const setCap = (max: number) => sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...((doc.reservations as Json | undefined) ?? {}), maxOpenPerRider: max } }));
const guests = (on: boolean) => sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 }, guestBooking: { ...((doc.guestBooking as Json | undefined) ?? {}), enabled: on, on } }));

type Ask = { when: string; pickup?: Json; dropoff?: Json; stops?: Json[]; categoryId?: string; body?: Json; who?: Rider };
const priceOf = async (a: Ask) => {
  const res = await (a.who ?? rider).quote({ categoryIds: [a.categoryId ?? "economy"], kind: "scheduled", scheduledAt: a.when, pickup: a.pickup ?? PLACES.sergels, dropoff: a.dropoff ?? PLACES.medborgar, stops: a.stops ?? [] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["quotes"][0] as Json;
};
const send = (a: Ask, quote: Json) =>
  (a.who ?? rider).post("/trips", { quoteId: quote["quoteId"], categoryId: a.categoryId ?? "economy", pickup: a.pickup ?? PLACES.sergels, dropoff: a.dropoff ?? PLACES.medborgar, stops: a.stops ?? [], kind: "scheduled", scheduledAt: a.when, paymentMethod: "cash", ...a.body });
const book = async (a: Ask) => {
  const res = await send(a, await priceOf(a));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
};
const open = async () => (await sim.db.selectFrom("trips").select("trip_id").where("kind", "=", "scheduled").where("status", "=", "requested").execute()).length;

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api, now: new Date("2026-11-05T05:00:00Z") });
  [rider, other] = [await sim.rider(0), await sim.rider(1)];
  owner = await sim.owner();
  await setCap(20);
  await guests(true);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
});

describe("a later ride sent again after a lost answer", () => {
  it("a new price and a new key within 2 minutes: the first ride is answered, one ride is stored", async () => {
    const when = at(180);
    const first = await book({ when });
    sim.clock.now = new Date(sim.clock.now.getTime() + 119_000);
    const again = await book({ when });
    expect(again["tripId"]).toBe(first["tripId"]);
    expect(again).toMatchObject({ status: first["status"], version: first["version"] });
    expect(await open()).toBe(1);
  });

  it("the same price with a new key: the first ride, not quote_used", async () => {
    const a = { when: at(180) };
    const quote = await priceOf(a);
    const first = await send(a, quote);
    const again = await send(a, quote);
    expect([again.status, again.body["tripId"]]).toEqual([201, first.body["tripId"]]);
  });

  it("the rider's last free place is taken by the first ride: still answered, never booked_rides_limit", async () => {
    await setCap(1);
    try {
      const when = at(180);
      expect((await book({ when }))["tripId"]).toBe((await book({ when }))["tripId"]);
    } finally {
      await setCap(20);
    }
  });

  it("two at the same moment: one ride", async () => {
    const a = { when: at(180) };
    const [q1, q2] = [await priceOf(a), await priceOf(a)];
    const [r1, r2] = await Promise.all([send(a, q1), send(a, q2)]);
    expect([r1.status, r2.status]).toEqual([201, 201]);
    expect(r1.body["tripId"]).toBe(r2.body["tripId"]);
    expect(await open()).toBe(1);
  });

  it("sent again with a card: nothing is held for a ride that is already booked", async () => {
    const pm = `pm_card__${rider.id}`;
    expect((await rider.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBeLessThan(300);
    const when = at(180);
    const first = await book({ when });
    const again = await book({ when, body: { paymentMethod: "card", paymentMethodId: pm } });
    expect(again["tripId"]).toBe(first["tripId"]);
    expect(fake.ops("hold")).toEqual([]);
  });
});

describe("not the same ride: two rides", () => {
  const base = () => ({ when: at(180) });
  const two = async (a: Ask, b: Ask) => {
    const [first, second] = [await book(a), await book(b)];
    expect(second["tripId"]).not.toBe(first["tripId"]);
    expect(await open()).toBe(2);
  };
  it("another time", () => two(base(), { when: at(240) }));
  it("another pickup", () => two(base(), { ...base(), pickup: FAR }));
  it("another drop-off", () => two(base(), { ...base(), dropoff: FAR }));
  it("a stop more", () => two(base(), { ...base(), stops: [STOP] }));
  it("another car type", () => two(base(), { ...base(), categoryId: "comfort" }));
  it("a guest's ride beside the rider's own", () => two(base(), { ...base(), body: { guestName: "Maria" } }));
  it("two guests", () => two({ ...base(), body: { guestName: "Maria" } }, { ...base(), body: { guestName: "Anna" } }));
  it("another rider", () => two(base(), { ...base(), who: other }));
  it("after 2 minutes", async () => {
    const when = at(180);
    await book({ when });
    sim.clock.now = new Date(sim.clock.now.getTime() + 121_000);
    await book({ when });
    expect(await open()).toBe(2);
  });
  it("the first one is cancelled", async () => {
    const when = at(180);
    const first = await book({ when });
    expect((await rider.command(first["tripId"], "cancel", { reasonCode: "plans_changed" })).status).toBe(200);
    expect((await book({ when }))["tripId"]).not.toBe(first["tripId"]);
  });
});
