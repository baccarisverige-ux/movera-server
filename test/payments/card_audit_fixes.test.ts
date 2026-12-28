import { sql } from "kysely";
import { ApiError } from "../../src/http/errors.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { drive, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { STRIPE_MINIMUM_MINOR, StripeRefused } from "../../src/payments/stripe.js";
import { insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * The payment audit of 2026-12-22 (Rules proofs payment-audit: report.md findings 1, 6, 7, 10; Fable 1's answer): the card
 * faults at the edges, whole rides over the HTTP API with the Stripe fake.
 */
const fake = cardFake();
const DAY = 86_400_000;
let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
let pm: string;
const db = () => sim.database.db;
const row = (tripId: string) => db().selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const live = () => fake.holds.filter((h) => h.status === "requires_capture");

/** Every ride before is over and the wallet is empty, so each test stands alone. */
async function clean() {
  for (const t of await db().selectFrom("trips").select("trip_id").where("ended_at", "is", null).execute())
    await owner.post(`/admin/trips/${t.trip_id}/cancel`, { reasonCode: "admin_other", note: "test", expectedVersion: (await owner.trip(t.trip_id))["version"] });
  await cardSweep(db(), sim.clock.now);
  // A ride a test left uncharged is long over for the next one.
  await sql`UPDATE trips SET ended_at = ended_at - interval '60 days' WHERE card_state IS NULL AND ended_at IS NOT NULL`.execute(db());
  await db().updateTable("rider_card_debts").set({ status: "waived", next_retry_at: null }).where("status", "in", ["open", "next_payment"]).execute();
  await db().deleteFrom("rider_wallets").where("rider_id", "=", rider.id).execute();
  await db().deleteFrom("card_attempt_failures" as never).execute();
  await db().deleteFrom("card_attempt_blocks" as never).execute();
  fake.reset();
}
async function book(body: Json = {}): Promise<{ tripId: string; price: number; res: { status: number; body: Json } }> {
  const quote = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0] as Json;
  const res = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: pm, ...body });
  return { tripId: res.body["tripId"] as string, price: quote["total"]["amountMinor"] as number, res };
}
/** Booked by card and taken by the driver. */
async function accepted(): Promise<{ tripId: string; price: number }> {
  await driver.moveTo(PLACES.nearSergels);
  const { tripId, price, res } = await book();
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  await sim.tick();
  const offer = await driver.offerFor(tripId);
  expect((await driver.accept(offer!)).status).toBe(200);
  return { tripId, price };
}
/** The card job as in production, once an hour for `days`. */
async function job(days: number) {
  const start = sim.clock.now.getTime();
  for (let h = 0; h <= days * 24; h++) await cardSweep(db(), new Date(start + h * 3_600_000));
}

const give = (amountMinor: number) => db().insertInto("rider_wallets").values({ rider_id: rider.id, currency: "SEK", balance_minor: amountMinor, updated_at: sim.clock.now }).onConflict((c) => c.columns(["rider_id", "currency"]).doUpdateSet({ balance_minor: amountMinor })).execute();
const priceNow = async () => Number(((await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0] as Json)["total"]["amountMinor"]);
async function finish(tripId: string) {
  await sim.advance(60);
  await driver.moveTo(PLACES.medborgar);
  await sim.advance(17 * 60);
  await driver.moveTo(PLACES.medborgar);
  const done = await driver.command(tripId, "complete");
  expect(done.status, JSON.stringify(done.body)).toBe(200);
}
const debts = (tripId: string) => db().selectFrom("rider_card_debts").select(["amount_minor", "status", "written_off_by"]).where("trip_id", "=", tripId).execute();


beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
  pm = `pm_card__${rider.id}`;
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBe(201);
  // Like Stripe: a hold or a charge under the smallest amount is refused with HTTP 400 (a capture too: ASSUMED, not yet
  // seen on real Stripe).
  const real = { hold: fake.card.hold.bind(fake.card), charge: fake.card.charge.bind(fake.card), capture: fake.card.capture.bind(fake.card) };
  const small = (op: string, i: { amountMinor: number; currency?: string; paymentIntentId?: string }) => {
    const currency = i.currency ?? fake.holds.find((h) => h.id === i.paymentIntentId)?.currency ?? "SEK";
    if (i.amountMinor >= STRIPE_MINIMUM_MINOR[currency]!) return;
    fake.calls.push({ op, ...i });
    throw new StripeRefused("amount_too_small");
  };
  fake.card.hold = async (i) => { small("hold", i); return real.hold(i); };
  fake.card.charge = async (i) => { small("charge", i); return real.charge(i); };
  fake.card.capture = async (i) => { small("capture", i); return real.capture(i); };
});
/** The rule of finding 6 counts from the moment its marker migration ran; the test clock is in the past. */
const deployedAt = (at: Date) => sql`UPDATE schema_migrations SET applied_at = ${at} WHERE name = '0221_no_hold_charge_from.sql'`.execute(db());
beforeEach(async () => {
  await clean();
  await deployedAt(new Date(sim.clock.now.getTime() - 30 * DAY));
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});

describe("finding 1: a hold is never placed again while the ride has no driver", () => {
  it("no driver takes a live ride: one hold in 14 days, no new one", async () => {
    const { tripId, res } = await book();
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    await job(14);
    expect((await row(tripId)).driver_id, "setup: nobody took it").toBeNull();
    expect(fake.ops("hold")).toHaveLength(1);
  });

  it("a driver has the ride: its hold is still renewed before it ends", async () => {
    const { tripId } = await accepted();
    const first = (await row(tripId)).payment_intent_id;
    await job(6);
    expect(fake.ops("hold").length).toBeGreaterThan(1);
    expect((await row(tripId)).payment_intent_id).not.toBe(first);
    expect(live(), "and only the new one is held").toHaveLength(1);
  });

  it("the driver gives the ride back and nobody else takes it: no new hold; taken again: renewed", async () => {
    const { tripId } = await accepted();
    await db().updateTable("trips").set({ driver_id: null, status: "searching" }).where("trip_id", "=", tripId).execute();
    await job(6);
    expect(fake.ops("hold")).toHaveLength(1);
    await db().updateTable("trips").set({ driver_id: driver.id, status: "accepted" }).where("trip_id", "=", tripId).execute();
    await job(5); // the old hold is still the ride's: a day before its end it is placed again
    expect(fake.ops("hold")).toHaveLength(2);
  });

  it("a booked later ride without a driver keeps its one new hold a day before the pickup", async () => {
    const { tripId } = await book();
    // Booked six days ahead; its first hold ends before the pickup.
    const pickup = new Date(sim.clock.now.getTime() + 6 * DAY);
    await db().updateTable("trips").set({ kind: "scheduled", status: "requested", scheduled_at: pickup, hold_expires_at: new Date(sim.clock.now.getTime() + 5 * DAY) }).where("trip_id", "=", tripId).execute();
    await job(4);
    expect(fake.ops("hold"), "not earlier").toHaveLength(1);
    await job(6);
    expect(fake.ops("hold"), "one new hold, not more").toHaveLength(2);
    expect((await row(tripId)).driver_id).toBeNull();
  });
});

describe("finding 6: Movera credit covered the whole price at booking, so nothing was held", () => {
  /** Booked with credit for the whole price; the rider lets the driver wait 7 minutes, so the price rises. */
  async function waited(): Promise<{ tripId: string; owes: number }> {
    await give(await priceNow());
    const { tripId } = await accepted();
    expect((await row(tripId)).card_state, "setup: nothing is held").toBeNull();
    await drive(driver, tripId, "arrived");
    await sim.advance(7 * 60);
    await drive(driver, tripId, "in_trip");
    const t = await row(tripId);
    const owes = Number(t.fare_minor) - Number(t.wallet_applied_minor);
    expect(owes, "setup: the card must pay something now").toBeGreaterThan(300);
    return { tripId, owes };
  }
  it("the price rises: the card job holds the part the card must pay, and the end takes it once", async () => {
    const { tripId, owes } = await waited();
    await cardSweep(db(), sim.clock.now);
    await cardSweep(db(), sim.clock.now);
    expect(fake.ops("hold").map((c) => c["amountMinor"])).toEqual([Math.ceil(owes * 1.2)]);
    expect(await row(tripId)).toMatchObject({ card_state: "held" });
    await finish(tripId);
    await job(2);
    expect(fake.totalPaid()).toBe(owes);
    expect(await row(tripId)).toMatchObject({ card_state: "captured", card_captured_minor: String(owes) });
    expect(await debts(tripId)).toEqual([]);
  });

  it("the ride ends before any hold: the saved card is charged once, and the driver is paid as before", async () => {
    const { tripId, owes } = await waited();
    await finish(tripId);
    await job(3);
    expect(fake.ops("charge").map((c) => c["amountMinor"])).toEqual([owes]);
    expect(fake.totalPaid()).toBe(owes);
    const t = await row(tripId);
    expect(t).toMatchObject({ card_state: "captured", card_captured_minor: String(owes) });
    expect(t.card_available_on, "his transfer waits until the money is there").not.toBeNull();
    // The refund goes back to the card, never more than it paid; the wallet part is hers to choose.
    const fare = Number(t.fare_minor);
    const res = await owner.post(`/admin/trips/${tripId}/refund`, { amount: { amountMinor: fare, currency: "SEK" }, reason: "test refund", expectedVersion: (await owner.trip(tripId))["version"] });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const back = await db().selectFrom("refunds").select(["amount_minor", "destination"]).where("trip_id", "=", tripId).execute();
    expect(back.map((r) => [Number(r.amount_minor), r.destination]).sort()).toEqual([[owes, "card"], [fare - owes, "wallet"]].sort());
  });

  it("the card refuses at the end: the part is a card debt; a refund lowers the debt first", async () => {
    const { tripId, owes } = await waited();
    await finish(tripId);
    fake.state.declineCharge = true;
    await cardSweep(db(), sim.clock.now);
    fake.state.declineCharge = false;
    expect(await row(tripId)).toMatchObject({ card_state: "debt" });
    expect(await debts(tripId)).toMatchObject([{ amount_minor: String(owes), status: "open" }]);
    const res = await owner.post(`/admin/trips/${tripId}/refund`, { amount: { amountMinor: 100, currency: "SEK" }, reason: "test refund", expectedVersion: (await owner.trip(tripId))["version"] });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await debts(tripId)).toMatchObject([{ amount_minor: String(owes - 100) }]);
  });

  it("refunded in full before the card job ran: the card is never charged, and its part is not paid out to her", async () => {
    const { tripId, owes } = await waited();
    await finish(tripId);
    const fare = Number((await row(tripId)).fare_minor);
    const res = await owner.post(`/admin/trips/${tripId}/refund`, { amount: { amountMinor: fare, currency: "SEK" }, reason: "test refund", expectedVersion: (await owner.trip(tripId))["version"] });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const back = await db().selectFrom("refunds").select(["amount_minor", "destination"]).where("trip_id", "=", tripId).execute();
    expect(back.map((r) => [Number(r.amount_minor), r.destination]).sort()).toEqual([[owes, "card"], [fare - owes, "wallet"]].sort());
    await job(2);
    expect(fake.totalPaid()).toBe(0);
    expect(await debts(tripId)).toEqual([]);
  });

  it("the credit still covers everything at the end: nothing is held, charged or owed", async () => {
    await give(await priceNow());
    const { tripId } = await accepted();
    await drive(driver, tripId, "in_trip");
    await cardSweep(db(), sim.clock.now);
    await finish(tripId);
    await job(2);
    expect([fake.ops("hold").length, fake.ops("charge").length, await debts(tripId)]).toEqual([0, 0, []]);
  });

  it("a new stop makes the ride dearer: the part above the credit is held before the change is made; refused = no change", async () => {
    await give(await priceNow());
    const { tripId } = await accepted();
    await drive(driver, tripId, "in_trip");
    const change = async () => {
      const v = (await rider.trip(tripId))["version"];
      const quote = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: v, dropoff: { address: "Bromma", lat: 59.3544, lng: 17.9415 }, stops: [] });
      expect(quote.status, JSON.stringify(quote.body)).toBeLessThan(300);
      return { quote: quote.body, res: await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, routeQuoteId: quote.body["routeQuoteId"] }) };
    };
    fake.state.declineHold = true;
    const no = await change();
    fake.state.declineHold = false;
    expect([no.res.status, no.res.body["reason"]]).toEqual([402, "payment_declined"]);
    const yes = await change();
    expect(yes.res.status, JSON.stringify(yes.res.body)).toBe(200);
    const owes = Number(yes.quote["total"]["amountMinor"]) - Number((await row(tripId)).wallet_applied_minor);
    expect(fake.ops("hold").at(-1)!["amountMinor"]).toBe(Math.ceil(owes * 1.2));
    expect(yes.quote["cardHold"]["amount"]["amountMinor"], "and she was shown it").toBe(Math.ceil(owes * 1.2));
  });

  const refund = async (tripId: string, amountMinor: number, reasonCode?: string) =>
    owner.post(`/admin/trips/${tripId}/refund`, { amount: { amountMinor, currency: "SEK" }, reason: "test refund", ...(reasonCode ? { reasonCode } : {}), expectedVersion: (await owner.trip(tripId))["version"] });

  for (const [name, age] of [
    ["ended before this rule was deployed", async (_tripId: string) => { await deployedAt(new Date(sim.clock.now.getTime() + 1_000)); }],
    ["ended more than 7 days ago and was never charged", async (tripId: string) => { await db().updateTable("trips").set({ ended_at: new Date(sim.clock.now.getTime() - 8 * DAY) }).where("trip_id", "=", tripId).execute(); }],
  ] as const)
    it(`a ride that ${name}: never charged, and a refund gives back only the credit that really paid`, async () => {
      const { tripId, owes } = await waited();
      await finish(tripId);
      await age(tripId);
      await job(1);
      expect([fake.totalPaid(), fake.ops("charge").length, await debts(tripId), (await row(tripId)).card_state]).toEqual([0, 0, [], null]);
      const fare = Number((await row(tripId)).fare_minor);
      const no = await refund(tripId, fare);
      expect([no.status, no.body["reason"]], JSON.stringify(no.body)).toEqual([400, "refund_too_large"]);
      expect(no.body["message"]).toMatch(/^At most .* is left to refund\. The card was never charged for this ride\.$/);
      const yes = await refund(tripId, fare - owes);
      expect(yes.status, JSON.stringify(yes.body)).toBe(201);
      const back = await db().selectFrom("refunds").select(["amount_minor", "destination"]).where("trip_id", "=", tripId).execute();
      expect(back.map((r) => [Number(r.amount_minor), r.destination])).toEqual([[fare - owes, "wallet"]]); // audit 9: back on her credit, nothing to choose
      const t = await row(tripId);
      expect([Number(t.refunded_minor), t.payment_status]).toEqual([fare - owes, "refunded"]);
      expect((await refund(tripId, 1)).status, "and nothing more").toBe(409);
    });

  it("such a ride, the driver carries the refund: one adjustment, his share x refund / the full price", async () => {
    const { tripId, owes } = await waited();
    await finish(tripId);
    await deployedAt(new Date(sim.clock.now.getTime() + 1_000));
    const t = await row(tripId);
    const [fare, share] = [Number(t.fare_minor), Number(t.driver_earnings_minor)];
    expect((await refund(tripId, fare - owes, "driver_fault")).status).toBe(201);
    const taken = await db().selectFrom("earnings_entries").select("amount_minor").where("trip_id", "=", tripId).where("kind", "=", "adjustment").execute();
    expect(taken.map((e) => Number(e.amount_minor))).toEqual([-Math.round((share * (fare - owes)) / fare)]);
  });

  it("only rides with a paid end are read", async () => {
    const { tripId, owes } = await waited();
    await finish(tripId);
    const like = await row(tripId);
    const extra: string[] = [];
    for (let i = 0; i < 55; i++) {
      const id = await insertTrip(db(), rider.id, { status: "cancelled_by_rider" });
      extra.push(id);
      await db().updateTable("trips").set({ zone_id: like.zone_id, payment_method: "card", payment_method_id: pm, payment_status: "pending", fare_minor: 9_500, wallet_applied_minor: 0, card_state: null, payment_intent_id: null, ended_at: new Date(like.ended_at!.getTime() - 60_000) }).where("trip_id", "=", id).execute();
    }
    await cardSweep(db(), sim.clock.now);
    expect(fake.ops("charge").map((c) => c["amountMinor"])).toEqual([owes]);
    await db().deleteFrom("trips").where("trip_id", "in", extra).execute();
  });

  it("no marker row: nobody is charged", async () => {
    const { tripId } = await waited();
    await finish(tripId);
    const kept = (await sql<{ sha256: string }>`DELETE FROM schema_migrations WHERE name = '0221_no_hold_charge_from.sql' RETURNING sha256`.execute(db())).rows[0]!;
    try {
      await job(3);
      expect([fake.totalPaid(), await debts(tripId), (await row(tripId)).card_state]).toEqual([0, [], null]);
    } finally {
      await sql`INSERT INTO schema_migrations (name, sha256) VALUES ('0221_no_hold_charge_from.sql', ${kept.sha256})`.execute(db());
    }
  });

  it("a ride paid in the car, or one that ended long ago, is never charged", async () => {
    const { tripId } = await waited();
    await finish(tripId);
    await db().updateTable("trips").set({ payment_method: "cash" }).where("trip_id", "=", tripId).execute();
    await cardSweep(db(), sim.clock.now);
    await db().updateTable("trips").set({ payment_method: "card", ended_at: new Date(sim.clock.now.getTime() - 8 * DAY) }).where("trip_id", "=", tripId).execute();
    await cardSweep(db(), sim.clock.now);
    expect(fake.totalPaid()).toBe(0);
  });
});

describe("finding 10: the card part is under Stripe's smallest charge", () => {
  const counted = async () => (await db().selectFrom("card_attempt_failures" as never).selectAll().where("rider_id" as never, "=", rider.id as never).execute()).length;

  it("booked: no hold, never \"declined\", nothing counted for the card block; at the end nothing is charged and Movera carries it", async () => {
    await give((await priceNow()) - 200);
    const { tripId } = await accepted();
    expect([fake.ops("hold").length, await counted(), (await row(tripId)).card_state]).toEqual([0, 0, null]);
    await drive(driver, tripId, "in_trip");
    await cardSweep(db(), sim.clock.now);
    await finish(tripId);
    await job(2);
    expect([fake.ops("hold").length, fake.ops("charge").length]).toEqual([0, 0]);
    expect(await debts(tripId)).toEqual([{ amount_minor: "200", status: "written_off", written_off_by: "system:under_minimum" }]);
  });

  it("a card part whose hold would reach the minimum but the part itself does not (2.80, held 3.36): no hold either", async () => {
    await give((await priceNow()) - 280);
    await accepted();
    expect([fake.ops("hold").length, await counted()]).toEqual([0, 0]);
  });

  it("exactly the minimum is held as before", async () => {
    await give((await priceNow()) - 300);
    await accepted();
    expect(fake.ops("hold").map((c) => c["amountMinor"])).toEqual([360]);
  });

  it("booked in the car and moved to card with such a part: no hold, not declined, not counted", async () => {
    await give((await priceNow()) - 200);
    const { tripId, res } = await book({ paymentMethod: "cash", paymentMethodId: undefined });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const moved = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.trip(tripId))["version"], paymentMethod: "card", paymentMethodId: pm });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect([fake.ops("hold").length, await counted(), (await row(tripId)).payment_method]).toEqual([0, 0, "card"]);
  });

  it("a dearer route that needs an extra hold under the minimum: the change is made, nothing is declined", async () => {
    const { tripId } = await accepted();
    await drive(driver, tripId, "in_trip");
    const v = (await rider.trip(tripId))["version"];
    const quote = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: v, dropoff: { address: "Bromma", lat: 59.3544, lng: 17.9415 }, stops: [] });
    // At today's test prices: a ride of 3.00 held at 3.60, now 4.00: the extra hold would be 1.20.
    await db().updateTable("trips").set({ fare_minor: 300, hold_amount_minor: 360 }).where("trip_id", "=", tripId).execute();
    await db().updateTable("route_quotes").set({ total_minor: 400, difference_minor: 100 }).where("route_quote_id", "=", quote.body["routeQuoteId"]).execute();
    fake.calls.length = 0;
    const res = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, routeQuoteId: quote.body["routeQuoteId"] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(fake.ops("hold")).toEqual([]);
    expect(await counted()).toBe(0);
  });
});

describe("finding 7: the end owes less than Stripe's smallest charge, or a capture is refused", () => {
  /** An ended card ride with a hold of 114.00 that owes `due`. */
  async function ended(due: number): Promise<{ tripId: string; intentId: string }> {
    const { tripId } = await accepted();
    await db().updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_status: "captured", fare_minor: due, fare_lines: JSON.stringify([]), wallet_applied_minor: 0 }).where("trip_id", "=", tripId).execute();
    await db().updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", driver.id).execute();
    return { tripId, intentId: (await row(tripId)).payment_intent_id! };
  }
  const holdState = (id: string) => fake.holds.find((h) => h.id === id)!.status;

  it("2.00 kr due: no capture is sent, the hold is given back at once, Movera carries the 2 kr", async () => {
    const { tripId, intentId } = await ended(200);
    await job(4);
    expect([fake.ops("capture").length, fake.ops("charge").length, fake.ops("cancel").length]).toEqual([0, 0, 1]);
    expect(holdState(intentId)).toBe("canceled");
    expect(await debts(tripId)).toEqual([{ amount_minor: "200", status: "written_off", written_off_by: "system:under_minimum" }]);
  });

  it("a refused capture: the hold is given back before the card is charged, once", async () => {
    const { tripId, intentId } = await ended(5_000);
    fake.state.refuseCapture = true;
    await job(1);
    expect(fake.calls.filter((c) => ["capture", "cancel", "charge"].includes(c.op)).map((c) => c.op)).toEqual(["capture", "cancel", "charge"]);
    expect(holdState(intentId)).toBe("canceled");
    expect(fake.totalPaid()).toBe(5_000);
    expect(await row(tripId)).toMatchObject({ card_state: "captured" });
  });

  it("a capture refused because the hold is already gone at Stripe: nothing to cancel, no job that never ends", async () => {
    const { tripId, intentId } = await ended(5_000);
    fake.holds.find((h) => h.id === intentId)!.status = "canceled";
    fake.state.refuseCapture = true;
    await job(1);
    expect(fake.ops("cancel")).toHaveLength(0);
    expect(await db().selectFrom("trip_card_holds").select("payment_intent_id").where("trip_id", "=", tripId).where("status", "=", "to_release").execute()).toEqual([]);
  });

  it("the cancel fails once: it is tried again until the hold is gone", async () => {
    const { intentId } = await ended(200);
    fake.state.cancelOutages = 1;
    await job(1);
    expect(holdState(intentId)).toBe("canceled");
  });

  it("an extra hold: a refused capture gives it back; a last part under the minimum is not captured from it", async () => {
    const { tripId, intentId } = await ended(11_600); // the main hold is 11 400
    const extra = (await fake.card.hold({ amountMinor: 1_000, currency: "SEK", customerId: "c", paymentMethodId: pm, metadata: { purpose: "ride_fare_extra", tripId }, idempotencyKey: `x:${tripId}` })).id;
    await db().insertInto("trip_card_holds").values({ payment_intent_id: extra, trip_id: tripId, change_id: "chg_1", amount_minor: 1_000, hold_expires_at: new Date(sim.clock.now.getTime() + 3 * DAY), status: "held", created_at: sim.clock.now }).execute();
    const main = Number((await row(tripId)).hold_amount_minor);
    await db().updateTable("trips").set({ fare_minor: main + 200 }).where("trip_id", "=", tripId).execute();
    await job(1);
    expect(fake.ops("capture").map((c) => [c["paymentIntentId"], c["amountMinor"]])).toEqual([[intentId, main]]);
    expect(holdState(extra)).toBe("canceled");
    expect(await debts(tripId)).toMatchObject([{ amount_minor: "200", status: "written_off" }]);
  });

  it("an extra hold whose capture is refused is given back, and the rest is charged", async () => {
    const { tripId } = await ended(100);
    const main = Number((await row(tripId)).hold_amount_minor);
    const extra = (await fake.card.hold({ amountMinor: 2_000, currency: "SEK", customerId: "c", paymentMethodId: pm, metadata: { purpose: "ride_fare_extra", tripId }, idempotencyKey: `y:${tripId}` })).id;
    await db().insertInto("trip_card_holds").values({ payment_intent_id: extra, trip_id: tripId, change_id: "chg_1", amount_minor: 2_000, hold_expires_at: new Date(sim.clock.now.getTime() + 3 * DAY), status: "held", created_at: sim.clock.now }).execute();
    await db().updateTable("trips").set({ fare_minor: main + 1_500 }).where("trip_id", "=", tripId).execute();
    const capture = fake.card.capture;
    fake.card.capture = async (i) => {
      if (i.paymentIntentId !== extra) return capture(i);
      fake.calls.push({ op: "capture", ...i });
      throw new StripeRefused("payment_intent_unexpected_state");
    };
    try {
      await job(1);
    } finally {
      fake.card.capture = capture;
    }
    expect(holdState(extra)).toBe("canceled");
    expect(fake.totalPaid()).toBe(main + 1_500);
  });

  it("the euro minimum: 0.49 is not captured and Movera carries it, 0.50 is captured", async () => {
    for (const [due, captures] of [[49, []], [50, [50]]] as const) {
      const { tripId, intentId } = await ended(due);
      await db().updateTable("trips").set({ currency: "EUR" }).where("trip_id", "=", tripId).execute();
      fake.holds.find((h) => h.id === intentId)!.currency = "EUR";
      fake.calls.length = 0;
      await job(1);
      expect(fake.ops("capture").map((c) => c["amountMinor"])).toEqual(captures);
      expect(await debts(tripId)).toEqual(due === 49 ? [{ amount_minor: "49", status: "written_off", written_off_by: "system:under_minimum" }] : []);
      await clean();
    }
  });

  describe("captured or cancelled by hand in Stripe", () => {
    const alerts = async (tripId: string) => (await db().selectFrom("card_alerts").select(["title", "detail"]).where("trip_id", "=", tripId).where("alert_key", "like", "hold_outside:%").execute()).map((a) => a.title);
    const taken = "A hold was captured outside the server";
    /** By hand: Stripe has taken `amount` on this hold; our own capture is refused from now on. */
    const byHand = (intentId: string, amount: number) => {
      Object.assign(fake.holds.find((h) => h.id === intentId)!, { status: "succeeded", amountReceivedMinor: amount });
      fake.state.refuseCapture = true;
    };
    const money = () => fake.calls.filter((c) => ["cancel", "charge"].includes(c.op)).map((c) => (c.op === "charge" ? c["amountMinor"] : "cancel"));

    it("a. the same amount: no second charge, captured, one alert; g. a later run does nothing more", async () => {
      const { tripId, intentId } = await ended(5_000);
      byHand(intentId, 5_000);
      await job(1);
      expect(money()).toEqual([]);
      expect(await row(tripId)).toMatchObject({ card_state: "captured", card_captured_minor: "5000" });
      expect(await alerts(tripId)).toEqual([taken]);
      // The run stopped before it was recorded: the next one reads the kept step, not Stripe.
      await db().updateTable("trips").set({ card_state: "held", card_captured_minor: null }).where("trip_id", "=", tripId).execute();
      const before = fake.calls.length;
      await job(1);
      expect(fake.calls.slice(before)).toEqual([]);
      expect([(await row(tripId)).card_captured_minor, await alerts(tripId)]).toEqual(["5000", [taken]]);
      // And a refund goes back on that same hold, never more than Stripe took.
      const res = await owner.post(`/admin/trips/${tripId}/refund`, { amount: { amountMinor: 5_000, currency: "SEK" }, reason: "test refund", expectedVersion: (await owner.trip(tripId))["version"] });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      await job(1);
      expect(fake.refunds.map((r) => [r.paymentIntentId, r.amountMinor])).toEqual([[intentId, 5_000]]);
    });

    it("b. less than due: exactly one more charge of the rest", async () => {
      const { tripId, intentId } = await ended(9_000);
      byHand(intentId, 4_000);
      await job(1);
      expect(money()).toEqual([5_000]);
      expect(await row(tripId)).toMatchObject({ card_state: "captured", card_captured_minor: "9000" });
      expect(await alerts(tripId)).toEqual([taken]);
    });

    it("c. more than due: no charge, the part above goes back to the card", async () => {
      const { tripId, intentId } = await ended(5_000);
      byHand(intentId, 11_400);
      await job(1);
      expect(money()).toEqual([]);
      expect(fake.refunds.map((r) => [r.paymentIntentId, r.amountMinor])).toEqual([[intentId, 6_400]]);
      expect(await alerts(tripId)).toEqual([taken]);
    });

    it("d. cancelled by hand: one charge of the due, no cancel sent, one alert", async () => {
      const { tripId, intentId } = await ended(5_000);
      fake.holds.find((h) => h.id === intentId)!.status = "canceled";
      fake.state.refuseCapture = true;
      await job(1);
      expect(money()).toEqual([5_000]);
      expect(await alerts(tripId)).toEqual(["A hold was cancelled outside the server"]);
    });

    it("e. Stripe does not answer the read: nothing is charged or cancelled in that run; the next one finishes once", async () => {
      const { tripId } = await ended(5_000);
      fake.state.refuseCapture = true;
      fake.state.retrieveOutages = 1;
      await cardSweep(db(), sim.clock.now);
      expect(money()).toEqual([]);
      expect(await row(tripId)).toMatchObject({ card_state: "held" });
      await job(1);
      expect(money()).toEqual(["cancel", 5_000]);
      expect(await row(tripId)).toMatchObject({ card_state: "captured" });
      expect(await alerts(tripId), "our own cancel is no alert").toEqual([]);
    });

    it("Stripe never answers the read: nothing is charged, one alert after 8 tries, a try every 6 hours at most; once it answers the ride is settled once", async () => {
      const { tripId, intentId } = await ended(5_000);
      byHand(intentId, 5_000);
      fake.state.retrieveOutages = Number.MAX_SAFE_INTEGER;
      const stuck = () => db().selectFrom("card_alerts").select("title").where("alert_key", "=", `card_job_stuck:${tripId}`).execute();
      await job(10); // past the end of the hold (7 days) too
      expect(money(), "never charged or cancelled without an answer").toEqual([]);
      expect(await row(tripId)).toMatchObject({ card_state: "held" });
      expect(await stuck()).toEqual([{ title: "A card payment step keeps failing" }]);
      expect(fake.ops("retrieve").filter((c) => c["id"] === intentId).length).toBeLessThan(60);
      fake.state.retrieveOutages = 0;
      for (let h = 0; h < 8; h++) await cardSweep(db(), new Date(sim.clock.now.getTime() + 11 * DAY + h * 3_600_000));
      expect(money()).toEqual([]);
      expect(await row(tripId)).toMatchObject({ card_state: "captured", card_captured_minor: "5000" });
      expect(await alerts(tripId)).toEqual([taken]);
    });

    it("Stripe does not know the hold (404): the end does not try for ever: charged once within a day", async () => {
      const { tripId, intentId } = await ended(5_000);
      fake.holds.splice(fake.holds.findIndex((h) => h.id === intentId), 1);
      const capture = fake.card.capture;
      // The real client: a 404 on a POST is "no answer", so only the read can tell.
      fake.card.capture = async (i) => { fake.calls.push({ op: "capture", ...i }); throw new ApiError("unavailable", "no answer", { reason: "payments_unavailable" }); };
      try {
        await job(2);
      } finally {
        fake.card.capture = capture;
      }
      expect(money()).toEqual([5_000]);
      expect(await row(tripId)).toMatchObject({ card_state: "captured" });
      expect(await alerts(tripId)).toEqual(["A hold was cancelled outside the server"]);
    });

    it("our own cancel, then the charge gets no answer: the next run knows the hold was ours to give back", async () => {
      const { tripId } = await ended(5_000);
      fake.state.refuseCapture = true;
      fake.state.chargeOutages = 1;
      await job(1);
      expect([fake.ops("cancel").length, fake.totalPaid(), await alerts(tripId)]).toEqual([1, 5_000, []]);
    });

    it("f. an extra hold captured by hand: Stripe's amount counts, the rest is charged as usual", async () => {
      const { tripId } = await ended(100);
      const main = Number((await row(tripId)).hold_amount_minor);
      const extra = (await fake.card.hold({ amountMinor: 4_000, currency: "SEK", customerId: "c", paymentMethodId: pm, metadata: { purpose: "ride_fare_extra", tripId }, idempotencyKey: `z:${tripId}` })).id;
      await db().insertInto("trip_card_holds").values({ payment_intent_id: extra, trip_id: tripId, change_id: "chg_1", amount_minor: 4_000, hold_expires_at: new Date(sim.clock.now.getTime() + 3 * DAY), status: "held", created_at: sim.clock.now }).execute();
      await db().updateTable("trips").set({ fare_minor: main + 3_500 }).where("trip_id", "=", tripId).execute();
      Object.assign(fake.holds.find((h) => h.id === extra)!, { status: "succeeded", amountReceivedMinor: 2_000 });
      const capture = fake.card.capture;
      fake.card.capture = async (i) => {
        if (i.paymentIntentId === extra) throw new StripeRefused("payment_intent_unexpected_state");
        return capture(i);
      };
      try {
        await job(1);
      } finally {
        fake.card.capture = capture;
      }
      expect(money()).toEqual([1_500]);
      expect(await row(tripId)).toMatchObject({ card_state: "captured", card_captured_minor: String(main + 3_500) });
      expect(await db().selectFrom("trip_card_holds").select(["status", "captured_minor"]).where("payment_intent_id", "=", extra).executeTakeFirstOrThrow()).toEqual({ status: "captured", captured_minor: "2000" });
      expect(await alerts(tripId)).toEqual([taken]);
    });
  });
});

describe("the refund room holds only money that came in: a card part that was written off is not in it", () => {
  it("a card part of 2.00 written off at the end: the whole price is refused, the rest is refunded and nothing more", async () => {
    await give((await priceNow()) - 200);
    const { tripId } = await accepted();
    await drive(driver, tripId, "in_trip");
    await finish(tripId);
    await cardSweep(db(), sim.clock.now);
    expect(await debts(tripId), "setup").toMatchObject([{ amount_minor: "200", status: "written_off" }]);
    const fare = Number((await row(tripId)).fare_minor);
    const refund = async (amountMinor: number) => owner.post(`/admin/trips/${tripId}/refund`, { amount: { amountMinor, currency: "SEK" }, reason: "test refund", expectedVersion: (await owner.trip(tripId))["version"] });
    const no = await refund(fare);
    expect([no.status, no.body["reason"]], JSON.stringify(no.body)).toEqual([400, "refund_too_large"]);
    expect(no.body["message"]).toMatch(/is left to refund\. A card part was never paid and is written off\.$/);
    expect((await refund(fare - 200)).status).toBe(201);
    const back = await db().selectFrom("refunds").select(["amount_minor", "destination"]).where("trip_id", "=", tripId).execute();
    expect(back.map((r) => [Number(r.amount_minor), r.destination])).toEqual([[fare - 200, "wallet"]]); // audit 9: her credit
    expect((await row(tripId)).payment_status).toBe("refunded");
  });
});
