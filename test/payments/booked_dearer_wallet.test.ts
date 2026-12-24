import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { drive } from "../e2e/harness.js";
import { FAR, HOUR, laterRideWorld, plus20, type Booked, type LaterRideWorld } from "./laterRideWorld.js";
import type { Json } from "../e2e/harness.js";

/**
 * Leading session 2026-12-24 22:56 UTC (money; contract 0.18.277 cardPayments.bookedDearerWallet): a ride booked for later
 * by Apple Pay or Google Pay that gets dearer has its rest held only on a NEW wallet sheet, never on the old sheet's
 * approval. A ride now is unchanged.
 */
let w: LaterRideWorld;
beforeAll(async () => {
  w = await laterRideWorld();
});
afterAll(() => w.stop());
beforeEach(() => w.clean());

const dearer = async (b: Booked) => w.quote({ kind: "scheduled", scheduledAt: b.atIso, dropoff: FAR });
const change = async (b: Booked, q: Json, more: Json = {}) => w.rider.post(`/trips/${b.id}/reschedule`, { quoteId: q["quoteId"], expectedVersion: await w.version(b.id), ...more });
async function unchanged(b: Booked) {
  const r = await w.row(b.id);
  expect([Number(r.fare_minor), r.payment_method_id, r.card_state]).toEqual([b.price, b.pm, "held"]);
  expect(await w.holds(b.id)).toEqual([]);
}

describe.each(["apple_pay", "google_pay"] as const)("a booked %s ride changed to a dearer ride", (m) => {
  it("without a new sheet: 402 wallet_no_higher_price with the price for the sheet; no bank is asked, nothing changes", async () => {
    const b = await w.book(m, 72);
    const q = await dearer(b);
    for (const more of [{}, { paymentMethodId: b.pm }]) {
      const res = await change(b, q, more);
      expect([res.status, res.body["reason"], res.body["details"]]).toEqual([402, "wallet_no_higher_price", [`walletSheet:${q["total"]["amountMinor"]}`]]);
      await unchanged(b);
    }
    expect(w.fake.ops("hold")).toEqual([]);
    expect(await w.sim.db.selectFrom("card_attempt_failures").selectAll().execute()).toEqual([]);
  });

  it("with the new sheet: the rest is held on it, the change is saved, and the new hold a day before uses it", async () => {
    const b = await w.book(m, 143);
    const main = (await w.row(b.id)).payment_intent_id;
    const q = await dearer(b);
    const price = Number(q["total"]["amountMinor"]);
    const pm = w.pmOf(m);
    const res = await change(b, q, { paymentMethodId: pm });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(w.fake.ops("hold").map((h) => [h["amountMinor"], h["paymentMethodId"], h["offSession"]])).toEqual([[plus20(price) - plus20(b.price), pm, undefined]]);
    const r = await w.row(b.id);
    expect([Number(r.fare_minor), r.payment_method, r.payment_method_id, r.payment_intent_id]).toEqual([price, m, pm, main]);
    await w.sweep(b.at - 23 * HOUR);
    expect(w.fake.ops("hold")[1]).toMatchObject({ amountMinor: plus20(price), paymentMethodId: pm, offSession: true });
  });

  it("the new sheet's card is refused: 402 payment_declined, counted, nothing changes; another sheet goes through", async () => {
    const b = await w.book(m, 72);
    const q = await dearer(b);
    w.fake.state.declineHold = true;
    const no = await change(b, q, { paymentMethodId: w.pmOf(m) });
    expect([no.status, no.body["reason"]]).toEqual([402, "payment_declined"]);
    await unchanged(b);
    expect(await w.sim.db.selectFrom("card_attempt_failures").select(["source", "state"]).execute()).toEqual([{ source: "route_change", state: "refused" }]);
    w.fake.state.declineHold = false;
    expect((await change(b, q, { paymentMethodId: w.pmOf(m) })).status).toBe(200);
  });

  it("the bank wants a check: 402, the same change again uses that one hold", async () => {
    const b = await w.book(m, 72);
    const q = await dearer(b);
    const pm = w.pmOf(m);
    w.fake.state.holdStatus = "requires_action";
    const ask = await change(b, q, { paymentMethodId: pm });
    expect([ask.status, ask.body["reason"]]).toEqual([402, "payment_action_required"]);
    await unchanged(b);
    w.fake.state.holdStatus = "requires_capture";
    const pi = String((ask.body["details"] as string[])[0]).replace("paymentIntentId:", "");
    w.fake.confirm3ds(pi);
    const res = await change(b, q, { paymentMethodId: pm });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await w.holds(b.id)).map((h) => [h.id, h.status])).toEqual([[pi, "held"]]);
    expect((await w.row(b.id)).payment_method_id).toBe(pm);
    expect(w.fake.ops("hold")).toHaveLength(1);
  });

  it("the check was closed and a new sheet approved: the waiting hold is given back, one hold is left", async () => {
    const b = await w.book(m, 72);
    const q = await dearer(b);
    w.fake.state.holdStatus = "requires_action";
    const ask = await change(b, q, { paymentMethodId: w.pmOf(m) });
    const pi = String((ask.body["details"] as string[])[0]).replace("paymentIntentId:", "");
    w.fake.state.holdStatus = "requires_capture";
    const pm = w.pmOf(m);
    expect((await change(b, q, { paymentMethodId: pm })).status).toBe(200);
    expect(w.fake.ops("cancel").map((c) => c["id"])).toEqual([pi]);
    expect(await w.holds(b.id)).toHaveLength(1);
    expect((await w.row(b.id)).payment_method_id).toBe(pm);
  });

  it("a payment method that is not from this wallet's sheet: 400, nothing held", async () => {
    const b = await w.book(m, 72);
    const q = await dearer(b);
    for (const pm of ["pm_plain_1", w.pmOf(m === "apple_pay" ? "google_pay" : "apple_pay"), `pm_${m === "apple_pay" ? "apple" : "google"}__someone_else`]) {
      const res = await change(b, q, { paymentMethodId: pm });
      expect([res.status, res.body["reason"]], pm).toEqual([400, "payment_method_not_available"]);
    }
    expect(w.fake.ops("hold")).toEqual([]);
    await unchanged(b);
  });

  it("dearer, then back to the first price: no sheet is asked for the cheaper one and the extra hold is given back", async () => {
    const b = await w.book(m, 72);
    expect((await change(b, await dearer(b), { paymentMethodId: w.pmOf(m) })).status).toBe(200);
    const back = await change(b, await w.quote({ kind: "scheduled", scheduledAt: b.atIso }));
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect((await w.holds(b.id)).map((h) => h.status)).toEqual(["to_release"]);
    expect(w.fake.ops("hold")).toHaveLength(1);
  });

  it("a dearer route on the way: the same rule, also after the bank's check", async () => {
    const b = await w.book(m, 3);
    expect((await w.driver.post(`/driver/reservations/${b.id}/accept`, {})).status).toBe(200);
    await w.jumpTo(b.at - HOUR + 1000);
    expect((await w.driver.post(`/driver/reservations/${b.id}/start`, {})).status).toBe(200);
    await w.jumpTo(b.at - 60_000);
    await drive(w.driver, b.id, "in_trip");
    w.fake.calls.length = 0;
    const route = await w.rider.post(`/trips/${b.id}/route-quote`, { expectedVersion: await w.version(b.id), dropoff: FAR, stops: [] });
    expect(route.status, JSON.stringify(route.body)).toBeLessThan(300);
    const go = (more: Json = {}) => w.patch(b.id, { routeQuoteId: route.body["routeQuoteId"], ...more });
    const no = await go();
    expect([no.status, no.body["reason"], no.body["details"]]).toEqual([402, "wallet_no_higher_price", [`walletSheet:${route.body["total"]["amountMinor"]}`]]);
    expect(w.fake.ops("hold")).toEqual([]);
    const pm = w.pmOf(m);
    w.fake.state.holdStatus = "requires_action";
    const ask = await go({ paymentMethodId: pm });
    expect([ask.status, ask.body["reason"]]).toEqual([402, "payment_action_required"]);
    w.fake.state.holdStatus = "requires_capture";
    const pi = String((ask.body["details"] as string[])[0]).replace("paymentIntentId:", "");
    w.fake.confirm3ds(pi);
    const res = await go({ paymentMethodId: pm, paymentIntentId: pi });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await w.holds(b.id)).map((h) => [h.id, h.status])).toEqual([[pi, "held"]]);
    expect((await w.row(b.id)).payment_method_id).toBe(pm);
  });
});

describe("a raised offer", () => {
  const raise = async (id: string, amountMinor: number, more: Json = {}) =>
    w.sim.request("POST", `/trips/${id}/raise-price`, w.rider.token, { increase: { amountMinor, currency: "SEK" }, expectedVersion: await w.version(id), ...more }, { headers: { "x-contract-version": "0.18.277" } });

  it("on a booked ride that is searched: a new sheet first", async () => {
    const b = await w.book("apple_pay", 3);
    await w.sim.db.updateTable("drivers").set({ online_status: "offline" }).execute();
    await w.sim.db.updateTable("trips").set({ status: "searching", version: (await w.row(b.id)).version + 1 }).where("trip_id", "=", b.id).execute();
    const inc = Math.floor(b.price * 0.8);
    const no = await raise(b.id, inc);
    expect([no.status, no.body["reason"], no.body["details"]]).toEqual([402, "wallet_no_higher_price", [`walletSheet:${b.price + inc}`]]);
    expect(w.fake.ops("hold")).toEqual([]);
    const pm = w.pmOf("apple_pay");
    const yes = await raise(b.id, inc, { paymentMethodId: pm });
    expect(yes.status, JSON.stringify(yes.body)).toBe(200);
    expect(w.fake.ops("hold").map((h) => h["paymentMethodId"])).toEqual([pm]);
  });

  it("on a ride now: as before, no sheet is asked and a sent one is not used", async () => {
    const b = await w.book("apple_pay", null);
    const res = await raise(b.id, Math.floor(b.price * 0.8), { paymentMethodId: w.pmOf("apple_pay") });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(w.fake.ops("hold").map((h) => h["paymentMethodId"])).toEqual([b.pm]);
    expect((await w.row(b.id)).payment_method_id).toBe(b.pm);
  });
});

it("a booked card ride that gets dearer is held on the saved card, as before", async () => {
  const b = await w.book("card", 72);
  expect((await change(b, await dearer(b))).status).toBe(200);
  expect(w.fake.ops("hold").map((h) => h["paymentMethodId"])).toEqual([b.pm]);
});
