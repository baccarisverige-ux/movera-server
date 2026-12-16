import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { holdAmountOf } from "../../src/payments/cardZone.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { fakeOsrm, PLACES, Sim, type Admin, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * Fable 3a (2026-12-16, choice B): the upgrade while searching is pay in the car only (contract.json#upgradeWhileSearching
 * .payment, RULE D). An upgrade price taken while the ride was cash must not be confirmed after the ride switched to a
 * card: the hold covers the old fare only. Until 0.18.226 names a reason, confirm answers 409 upgrade_quote_expired
 * (nothing changes, nothing held); a new upgrade-quote then says upgrade_not_offered (payment_method). A plain cash
 * upgrade still works, and a switch to card AFTER a confirmed upgrade holds on the new, higher fare.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, stripe: fake.api });
  setCardStripe(fake.api);
  rider = await sim.rider(0);
  await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: pm(), consent: true })).status).toBe(201);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
  await osrm.close();
});
afterEach(async () => {
  const active = await rider.get("/rider/trips/active");
  if (active.status === 200) await rider.command(active.body.tripId, "cancel", { reasonCode: "plans_changed" });
  await sim.advance(5);
  fake.reset();
});

const pm = () => `pm_card__${rider.id}`;
const trip = async (tripId: string) => (await rider.get(`/trips/${tripId}`)).body;
const toCard = async (tripId: string) => {
  const res = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await trip(tripId))["version"], paymentMethod: "card", paymentMethodId: pm() });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};
const upgradeQuote = (tripId: string) => rider.post(`/trips/${tripId}/upgrade-quote`, {});
const confirm = async (tripId: string, upgradeQuoteId: string) => rider.post(`/trips/${tripId}/upgrade`, { expectedVersion: (await trip(tripId))["version"], upgradeQuoteId });

describe("Fable 3a: an upgrade is never confirmed on a ride that left pay in the car", () => {
  it("(i) cash ride → upgrade quote → switch to card → confirm: 409 upgrade_quote_expired; fare, category and hold unchanged", async () => {
    const { tripId } = await rider.book({ categoryId: "economy" });
    await sim.advance(121);
    const q = await upgradeQuote(tripId);
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    await toCard(tripId);
    const before = await trip(tripId);
    const holds = fake.ops("hold").length;
    const res = await confirm(tripId, q.body["upgradeQuoteId"]);
    expect([res.status, res.body["reason"]]).toEqual([409, "upgrade_quote_expired"]);
    const after = await trip(tripId);
    expect([after["fare"], after["categoryId"], after["cardHold"], after["version"]]).toEqual([before["fare"], before["categoryId"], before["cardHold"], before["version"]]);
    expect(after["categoryId"]).toBe("economy");
    expect(fake.ops("hold").length).toBe(holds);
  });

  it("(ii) a new upgrade quote on that card ride: 409 upgrade_not_offered (payment_method)", async () => {
    const { tripId } = await rider.book({ categoryId: "economy" });
    await sim.advance(121);
    await toCard(tripId);
    const q = await upgradeQuote(tripId);
    expect([q.status, q.body["reason"], q.body["details"]]).toEqual([409, "upgrade_not_offered", ["payment_method"]]);
  });

  it("(iii) a plain cash upgrade still works; a switch to card after it holds on the new, higher fare", async () => {
    const { tripId } = await rider.book({ categoryId: "economy" });
    await sim.advance(121);
    const q = await upgradeQuote(tripId);
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    const res = await confirm(tripId, q.body["upgradeQuoteId"]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect([res.body["categoryId"], res.body["fare"], res.body["paymentMethod"]]).toEqual(["priority", q.body["fare"], "cash"]);
    await toCard(tripId);
    const fare = q.body["fare"]["amountMinor"] as number;
    expect(fake.ops("hold")).toEqual([expect.objectContaining({ amountMinor: holdAmountOf(fare, 20) })]);
    expect((await trip(tripId))["cardHold"]).toEqual({ amount: { amountMinor: holdAmountOf(fare, 20), currency: q.body["fare"]["currency"] } });
  });
});
