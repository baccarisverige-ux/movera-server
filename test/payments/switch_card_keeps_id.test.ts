import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { creditWallet } from "../../src/riders/wallet.js";
import { bookAndAccept, fakeOsrm, PLACES, Sim, type Driver, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * Row L-METHOD-CARD-EMPTY-ID (Fable L 2026-12-23), the server check: can a ride say "card" without its card's id?
 * Yes, when a ride paid in the car is moved to a card and the card has nothing to hold (the wallet pays it all, or the
 * card part is under Stripe's smallest charge): placeCardHold returns no hold, and the switch kept only the method, so
 * the id the rider sent was lost. The rider app then holds "card:" with an empty id, and the card job has no card.
 */
const F = cardFake();
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, stripe: F.api });
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  const owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("L-METHOD-CARD-EMPTY-ID: a ride moved to a card keeps the card's id", () => {
  it("the wallet pays it all: moved to the card, the ride names the card the rider chose", async () => {
    await sim.db.transaction().execute((trx) => creditWallet(trx, rider.id, { amountMinor: 1_000_000, currency: "SEK" }, null, sim.clock.now, "adjustment"));
    await driver.moveTo(PLACES.nearSergels);
    const { tripId } = await bookAndAccept(sim, rider, driver);
    const before = await sim.db.selectFrom("trips").select(["fare_minor", "wallet_applied_minor", "payment_method"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect(before.payment_method, "setup: paid in the car").toBe("cash");
    expect(Number(before.wallet_applied_minor), "setup: the wallet pays it all").toBe(Number(before.fare_minor));
    const card = `pm_card__${rider.id}`;
    const res = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.trip(tripId))["version"], paymentMethod: "card", paymentMethodId: card });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect([res.body["paymentMethod"], res.body["paymentMethodId"]]).toEqual(["card", card]);
    expect((await rider.trip(tripId))["paymentMethodId"]).toBe(card);
    expect((await sim.db.selectFrom("trips").select("payment_method_id").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).payment_method_id).toBe(card);
  });
});
