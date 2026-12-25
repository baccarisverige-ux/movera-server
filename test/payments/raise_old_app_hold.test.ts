import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * A card ride's price is never above what its card holds because of a raise, whatever version the app sends
 * (contract.json#dispatch.raisePrice, #cardPayments.routeChangeHold). A Stripe stand-in.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const row = (id: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const extras = (id: string) => sim.db.selectFrom("trip_card_holds").select(["payment_intent_id", "amount_minor", "status"]).where("trip_id", "=", id).execute();

async function booked(method: "card" | "cash" | "apple_pay"): Promise<{ id: string; price: number }> {
  const quote = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0] as Json;
  const pay = method === "apple_pay" ? { paymentMethod: "apple_pay", paymentMethodId: "pm_apple_raise", walletAgreement: { version: 1, accepted: true } } : method === "card" ? { paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` } : { paymentMethod: "cash" };
  const res = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", ...pay });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  fake.calls.length = 0;
  return { id: res.body["tripId"] as string, price: quote["total"]["amountMinor"] as number };
}
/** null = an app that sends no version. */
const raise = async (id: string, amountMinor: number, version: string | null) =>
  sim.request("POST", `/trips/${id}/raise-price`, rider.token, { increase: sek(amountMinor), expectedVersion: (await rider.trip(id))["version"] }, version ? { headers: { "x-contract-version": version } } : {});
/** Nothing of the raise is on the trip. */
async function unchanged(id: string, before: Awaited<ReturnType<typeof row>>) {
  const now = await row(id);
  expect([now.fare_minor, now.version, now.driver_earnings_minor, now.fare_lines]).toEqual([before.fare_minor, before.version, before.driver_earnings_minor, before.fare_lines]);
  expect(await extras(id)).toEqual([]);
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  const owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: "released" }).where("ended_at", "is", null).execute();
  for (const t of ["card_attempt_failures", "card_attempt_blocks"] as const) await sim.db.deleteFrom(t).execute();
});

describe("a raise on a card ride from an app before 0.18.245", () => {
  it.each(["0.18.244", null])("version %s: the price never goes above what the card holds", async (version) => {
    const { id, price } = await booked("card");
    const before = await row(id);
    const res = await raise(id, Math.floor(price * 0.8), version);
    const after = await row(id);
    const held = Number(after.hold_amount_minor ?? 0) + (await extras(id)).filter((x) => x.status === "held").reduce((n, x) => n + Number(x.amount_minor), 0);
    expect(Number(after.fare_minor) <= held, `status ${res.status}; price before ${before.fare_minor}, after ${after.fare_minor}; held ${held}`).toBe(true);
    // Refused with the reason these apps have their own words for; nothing is held, charged or changed.
    expect([res.status, res.body["reason"]]).toEqual([400, "raise_too_high"]);
    await unchanged(id, before);
    expect([fake.ops("hold"), fake.ops("charge")]).toEqual([[], []]);
  });
  it.each(["0.18.244", null])("version %s: a raise the hold covers is saved as before; one more that passes it is refused", async (version) => {
    const { id, price } = await booked("card");
    const inc = Math.floor(price * 0.1);
    expect((await raise(id, inc, version)).status).toBe(200);
    expect(Number((await row(id)).fare_minor)).toBe(price + inc);
    const before = await row(id);
    const no = await raise(id, Math.floor(price * 0.2), version);
    expect([no.status, no.body["reason"]]).toEqual([400, "raise_too_high"]);
    await unchanged(id, before);
    expect(fake.ops("hold")).toEqual([]);
  });
  it("Apple Pay is a card ride too; pay in the car is raised as before", async () => {
    const wallet = await booked("apple_pay");
    const before = await row(wallet.id);
    const no = await raise(wallet.id, Math.floor(wallet.price * 0.8), null);
    expect([no.status, no.body["reason"]]).toEqual([400, "raise_too_high"]);
    await unchanged(wallet.id, before);
    await rider.command(wallet.id, "cancel", { reasonCode: "plans_changed" });
    const cash = await booked("cash");
    const inc = Math.floor(cash.price * 0.8);
    expect((await raise(cash.id, inc, null)).status).toBe(200);
    expect(Number((await row(cash.id)).fare_minor)).toBe(cash.price + inc);
    expect(fake.ops("hold")).toEqual([]);
  });
});
