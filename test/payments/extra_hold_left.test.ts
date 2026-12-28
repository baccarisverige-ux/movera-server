import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { drive, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * L-EXTRA-HOLD-LEFT (2026-12-22): Movera credit covers a whole card ride, so it has no main hold. A raised price or a dearer
 * route then places only an EXTRA hold (trip_card_holds). When such a ride ends and the card owes nothing, the card job lets
 * that hold go; a hold that may still be needed stays. Whole rides over the HTTP API with the Stripe fake.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const db = () => sim.database.db;
const row = (id: string) => db().selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const extras = async (id: string) => (await db().selectFrom("trip_card_holds").select("status").where("trip_id", "=", id).orderBy("created_at").execute()).map((x) => x.status);
const give = (amountMinor: number) => db().insertInto("rider_wallets").values({ rider_id: rider.id, currency: "SEK", balance_minor: amountMinor, updated_at: sim.clock.now }).onConflict((c) => c.columns(["rider_id", "currency"]).doUpdateSet({ balance_minor: amountMinor })).execute();
const balance = async () => Number((await db().selectFrom("rider_wallets").select("balance_minor").where("rider_id", "=", rider.id).executeTakeFirst())?.balance_minor ?? 0);
const run = async (times = 1) => { for (let i = 0; i < times; i++) await cardSweep(db(), sim.clock.now); };
/** What was taken or asked at Stripe since the ride's extra hold: the repair may only cancel. */
const taken = () => [fake.ops("capture").length, fake.ops("charge").length, fake.totalPaid()];

/** A live card ride; `credit` = Movera credit covers the whole price, so nothing is held. */
async function booked(credit = true): Promise<{ id: string; price: number }> {
  const quote = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0] as Json;
  const price = Number(quote["total"]["amountMinor"]);
  await give(credit ? price : 0);
  const res = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body["tripId"] as string;
  expect((await row(id)).card_state, "setup").toBe(credit ? null : "held");
  return { id, price };
}
async function raised(credit = true) {
  const { id, price } = await booked(credit);
  const res = await sim.request("POST", `/trips/${id}/raise-price`, rider.token, { increase: { amountMinor: Math.floor(price * 0.8), currency: "SEK" }, expectedVersion: (await rider.trip(id))["version"] }, { headers: { "x-contract-version": "0.18.245" } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(await extras(id), "setup: only the extra hold").toEqual(["held"]);
  return id;
}
async function take(id: string) {
  await driver.moveTo(PLACES.nearSergels);
  await sim.tick();
  expect((await driver.accept((await driver.offerFor(id))!)).status).toBe(200);
}
/** A dearer destination on a ride a driver has: only the part above the credit is held. */
async function rerouted() {
  const { id } = await booked();
  await take(id);
  await drive(driver, id, "arrived");
  const version = (await rider.trip(id))["version"];
  const quote = await rider.post(`/trips/${id}/route-quote`, { expectedVersion: version, dropoff: { address: "Bromma", lat: 59.3544, lng: 17.9415 }, stops: [] });
  expect(quote.status, JSON.stringify(quote.body)).toBeLessThan(300);
  const res = await rider.send("PATCH", `/trips/${id}`, { expectedVersion: version, routeQuoteId: quote.body["routeQuoteId"] });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(await extras(id), "setup: only the extra hold").toEqual(["held"]);
  return id;
}
const riderCancels = async (id: string) => {
  const res = await rider.post(`/trips/${id}/cancel`, { expectedVersion: (await rider.trip(id))["version"], reasonCode: "plans_changed" });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};
const adminCancels = async (id: string) => {
  const res = await owner.post(`/admin/trips/${id}/cancel`, { reasonCode: "admin_other", note: "test", expectedVersion: (await owner.trip(id))["version"] });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};
const noShow = async (id: string) => {
  await sim.advance(20 * 60);
  await driver.moveTo(PLACES.sergels);
  const res = await driver.command(id, "no-show", { reasonCode: "rider_no_show" });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};
async function complete(id: string) {
  await drive(driver, id, "in_trip");
  await sim.advance(18 * 60);
  await driver.moveTo(PLACES.medborgar);
  const res = await driver.command(id, "complete");
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
/** Let go once, nothing taken, and a later run does nothing more. */
async function letGo(id: string) {
  const hold = (await db().selectFrom("trip_card_holds").select("payment_intent_id").where("trip_id", "=", id).executeTakeFirstOrThrow()).payment_intent_id;
  expect((await row(id)).ended_at, "setup: ended").not.toBeNull();
  const before = await row(id);
  await run(3);
  expect(await extras(id)).toEqual(["released"]);
  expect(fake.ops("cancel").map((c) => c["id"])).toEqual([hold]);
  expect(taken()).toEqual([0, 0, 0]);
  expect(await row(id), "the ride itself is not changed").toEqual(before);
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
  // The no-hold charge rule counts from its marker migration; the test clock is in the past.
  await db().updateTable("schema_migrations" as never).set({ applied_at: new Date(sim.clock.now.getTime() - 30 * 86_400_000) } as never).where("name" as never, "=", "0221_no_hold_charge_from.sql" as never).execute();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  for (const t of await db().selectFrom("trips").select("trip_id").where("ended_at", "is", null).execute()) await adminCancels(t.trip_id);
  await db().updateTable("trips").set({ card_state: "released" }).where("card_state", "=", "held").execute();
  await db().updateTable("trip_card_holds").set({ status: "released" }).where("status", "in", ["held", "to_release"]).execute();
  await db().deleteFrom("card_ops").execute();
  fake.reset();
  setCardStripe(fake.api);
});

describe("the ride ended and the card owes nothing: the extra hold is let go", () => {
  it("a. a raise, then no driver: the search ends by itself", async () => {
    const id = await raised();
    for (let i = 0; i < 4 && (await row(id)).status !== "expired"; i++) {
      await driver.moveTo({ lat: 59.9, lng: 17.6 });
      await sim.advance(5 * 60 + 5);
    }
    expect((await row(id)).status).toBe("expired");
    await letGo(id);
  });
  it("b. a raise, then the rider cancels", async () => {
    const id = await raised();
    await riderCancels(id);
    await letGo(id);
  });
  it("c. a raise, then an admin cancels", async () => {
    const id = await raised();
    await adminCancels(id);
    await letGo(id);
  });
  it("c. a raise, then the driver's no-show: the fee is in her wallet as before (a ride with no main hold), once", async () => {
    const id = await raised();
    await take(id);
    await drive(driver, id, "arrived");
    await noShow(id);
    const fee = await db().selectFrom("rider_fees").select(["amount_minor", "kind"]).where("trip_id", "=", id).executeTakeFirstOrThrow();
    expect(Number(fee.amount_minor)).toBeGreaterThan(0);
    const wallet = await balance();
    await letGo(id);
    expect(await balance()).toBe(wallet);
  });
  it("d. a dearer route, then the rider cancels", async () => {
    const id = await rerouted();
    await riderCancels(id);
    await letGo(id);
  });
  it("d. a dearer route, then an admin cancels", async () => {
    const id = await rerouted();
    await adminCancels(id);
    await letGo(id);
  });
  it("completed, and refunded in full before the card job ran: the card owes nothing", async () => {
    const id = await raised();
    await take(id);
    await complete(id);
    const fare = Number((await row(id)).fare_minor);
    const res = await owner.post(`/admin/trips/${id}/refund`, { amount: { amountMinor: fare, currency: "SEK" }, reason: "test refund", expectedVersion: (await owner.trip(id))["version"] });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    await letGo(id);
  });
  it("old ones: cleared in small numbers per run; one past its bank time is only closed, no call to Stripe", async () => {
    const id = await raised();
    await riderCancels(id);
    const old = new Date(sim.clock.now.getTime() - 86_400_000);
    for (const n of [1, 2, 3, 4]) await db().insertInto("trip_card_holds").values({ payment_intent_id: `pi_old_${n}`, trip_id: id, change_id: `old:${n}`, amount_minor: 500, hold_expires_at: n === 1 ? old : new Date(sim.clock.now.getTime() + 86_400_000), status: "held", created_at: old }).execute();
    const left = async () => (await extras(id)).filter((s) => s === "held").length;
    await cardSweep(db(), sim.clock.now, 2);
    expect(await left()).toBe(3);
    await cardSweep(db(), sim.clock.now, 2);
    expect(await left()).toBe(1);
    await cardSweep(db(), sim.clock.now, 2);
    await cardSweep(db(), sim.clock.now, 2);
    expect(new Set(await extras(id))).toEqual(new Set(["released"]));
    expect(fake.ops("cancel").map((c) => c["id"])).not.toContain("pi_old_1");
    expect(fake.ops("cancel")).toHaveLength(4);
    expect(taken()).toEqual([0, 0, 0]);
  });
  it("Stripe does not answer the cancel: tried again later until it is gone", async () => {
    const id = await raised();
    await riderCancels(id);
    fake.state.cancelOutages = 1;
    await run();
    expect(await extras(id)).toEqual(["to_release"]);
    await cardSweep(db(), new Date(sim.clock.now.getTime() + 3_600_000));
    expect(await extras(id)).toEqual(["released"]);
  });
});

describe("a hold that may still be needed stays", () => {
  const stays = async (id: string) => {
    await run(2);
    expect(await extras(id)).toEqual(["held"]);
    expect(fake.ops("cancel")).toEqual([]);
  };
  it("the ride is still searching, and still running with a driver", async () => {
    const id = await raised();
    await stays(id);
    await take(id);
    await stays(id);
    await drive(driver, id, "in_trip");
    await stays(id);
  });
  it("a finished ride whose charge is not done (the card job waits after a failure): kept, then taken from it once", async () => {
    const id = await raised();
    await take(id);
    await complete(id);
    const t = await row(id);
    const owes = Number(t.fare_minor) - Number(t.wallet_applied_minor);
    expect(owes, "setup: the card pays the raise").toBeGreaterThan(300);
    await db().insertInto("card_job_failures").values({ ref_id: id, tries: 1, next_try_at: new Date(sim.clock.now.getTime() + 600_000), last_error: "test", updated_at: sim.clock.now }).execute();
    await stays(id);
    await db().deleteFrom("card_job_failures").where("ref_id", "=", id).execute();
    await run(3);
    expect(await extras(id)).toEqual(["captured"]);
    expect([fake.ops("capture").map((c) => c["amountMinor"]), fake.ops("charge").length, fake.totalPaid()]).toEqual([[owes], 0, owes]);
    expect((await row(id)).card_state).toBe("captured");
  });
  it("a finished ride over a week old that still shows a card part (never charged by the job): left alone", async () => {
    const id = await raised();
    await take(id);
    await complete(id);
    await db().updateTable("trips").set({ ended_at: new Date(sim.clock.now.getTime() - 8 * 86_400_000) }).where("trip_id", "=", id).execute();
    await stays(id);
  });
  for (const kind of ["capture", "charge"] as const) for (const status of ["pending", "done"] as const)
    it(`a ${kind} on the ride that is ${status === "pending" ? "in flight / not answered" : "done at Stripe but not yet written on the hold"}`, async () => {
      const id = await raised();
      await riderCancels(id);
      await db().insertInto("card_ops").values({ op_key: `ride_${kind}:${id}:x`, kind, ref_id: id, status, stripe_id: null, result: null, payload: null, created_at: sim.clock.now, done_at: null }).execute();
      await stays(id);
    });
  it("the main hold is still held (the ride's own settling waits): both stay; then that path lets both go", async () => {
    const id = await raised(false);
    await riderCancels(id);
    await db().insertInto("card_job_failures").values({ ref_id: id, tries: 1, next_try_at: new Date(sim.clock.now.getTime() + 600_000), last_error: "test", updated_at: sim.clock.now }).execute();
    await stays(id);
    expect((await row(id)).card_state).toBe("held");
    await db().deleteFrom("card_job_failures").where("ref_id", "=", id).execute();
    await run(3);
    expect([await extras(id), (await row(id)).card_state, fake.ops("cancel").length]).toEqual([["released"], "released", 2]);
  });
  it("a no-show fee on a ride with a main hold waits for the card: kept until it is taken, once", async () => {
    const id = await raised(false);
    await take(id);
    await drive(driver, id, "arrived");
    await noShow(id);
    const fee = Number((await db().selectFrom("rider_fees").select("amount_minor").where("trip_id", "=", id).executeTakeFirstOrThrow()).amount_minor);
    await db().insertInto("card_job_failures").values({ ref_id: id, tries: 1, next_try_at: new Date(sim.clock.now.getTime() + 600_000), last_error: "test", updated_at: sim.clock.now }).execute();
    await stays(id);
    await db().deleteFrom("card_job_failures").where("ref_id", "=", id).execute();
    await run(3);
    expect([fake.totalPaid(), await extras(id)]).toEqual([fee, ["released"]]);
  });
});
