import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nextRideTakesDebts } from "../../src/payments/cardDebtPay.js";
import { claimDebt, dailyTry } from "../../src/payments/cardDebtRetry.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { Sim, type Admin, type Rider } from "../e2e/harness.js";
import { insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";

/**
 * Owner: one try a day, 8 in all. The daily job reads a list of debts and works through it; a debt another path tried (the
 * next ride, Pay now) or settled after that reading is looked at again before the card is asked.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
const HOUR = 3_600_000;
const db = () => sim.database.db;
const pm = (name: string) => `pm_card_${name}__${rider.id}`;
const at = (h: number) => new Date(sim.clock.now.getTime() + h * HOUR);
let seq = 0;
async function debt(o: { retries?: number } = {}) {
  const tripId = await insertTrip(db(), rider.id, { status: "completed" });
  await db().updateTable("trips").set({ zone_id: "Z001", payment_method: "card", card_state: "debt", ended_at: sim.clock.now }).where("trip_id", "=", tripId).execute();
  const id = `cdb_d_${++seq}_${tripId}`;
  await db().insertInto("rider_card_debts").values({ debt_id: id, rider_id: rider.id, trip_id: tripId, currency: "SEK", amount_minor: 700, payment_method_id: pm("own"), retries: o.retries ?? 0, next_retry_at: null, status: "open", created_at: at(-30), paid_at: null }).execute();
  const row = () => db().selectFrom("rider_card_debts").selectAll().where("debt_id", "=", id).executeTakeFirstOrThrow();
  return { id, tripId, row, tries: () => db().selectFrom("rider_card_debt_tries").select(["n", "kind", "result"]).where("debt_id", "=", id).orderBy("n").execute() };
}
type Debt = Awaited<ReturnType<typeof debt>>;
const nextRide = () => nextRideTakesDebts(db(), fake.card, { trip_id: "trp_next", rider_id: rider.id, currency: "SEK", payment_method_id: pm("own"), payment_method: "card" } as never, sim.clock.now);
const charges = () => fake.ops("charge").length;
/** The daily job's try with the row it read earlier. */
const daily = (listed: Awaited<ReturnType<Debt["row"]>>, h = 0) => dailyTry(db(), fake.card, listed as never, at(h));

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 }, cardDebtRetry: { enabled: true, triesPerDay: 1, maxTries: 8 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: pm("own"), consent: true })).status).toBe(201);
  await db().updateTable("rider_cards").set({ created_at: at(-1000), consent_at: at(-1000) }).execute();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  fake.state.declineCharge = true;
  fake.state.chargeDeclineCode = "insufficient_funds";
  await sim.advance(3600);
  await db().updateTable("rider_card_debts").set({ status: "waived", paid_by: null }).where("status", "in", ["open", "next_payment", "disputed"]).execute();
});

describe("a try by another path after the daily job read its list", () => {
  it("a ride took a try, refused: the daily job does not try again that day", async () => {
    const d = await debt();
    const listed = await d.row();
    expect(await nextRide()).toBe(1);
    expect(await daily(listed)).toBe(false);
    expect(charges()).toBe(1);
    expect(await d.tries()).toEqual([{ n: 1, kind: "next_ride", result: "declined" }]);
    // The next day it goes on.
    expect(await daily(await d.row(), 24)).toBe(true);
    expect(charges()).toBe(2);
  });

  it("the count of 8 is used up by one, not by two: the last try goes to the day after", async () => {
    const d = await debt({ retries: 6 });
    const listed = await d.row();
    await nextRide();
    await daily(listed);
    expect(await d.row()).toMatchObject({ status: "open", stop_reason: null });
    expect(await d.tries()).toHaveLength(1);
    await cardSweep(db(), at(25));
    expect(await d.row()).toMatchObject({ status: "next_payment", stop_reason: "max_tries" });
    await cardSweep(db(), at(50));
    expect(charges()).toBe(2);
  });

  it("the rider's Pay now was refused: no daily try that day", async () => {
    const d = await debt();
    const listed = await d.row();
    expect((await rider.post(`/rider/card-debts/${d.tripId}/pay`, { paymentMethodId: pm("own") })).status).toBe(402);
    await daily(listed);
    expect(charges()).toBe(1);
  });

  it("lowered meanwhile (a refund): the daily try asks for what is owed now", async () => {
    const d = await debt();
    const listed = await d.row();
    await db().updateTable("rider_card_debts").set({ amount_minor: 400 }).where("debt_id", "=", d.id).execute();
    fake.state.declineCharge = false;
    expect(await daily(listed)).toBe(true);
    expect(fake.ops("charge").map((c) => c["amountMinor"])).toEqual([400]);
  });

  it("stopped meanwhile (a dead card), or in dispute: no try", async () => {
    const d = await debt();
    const listed = await d.row();
    fake.state.chargeDeclineCode = "lost_card";
    await nextRide();
    await daily(listed, 25);
    expect(charges()).toBe(1);
    const e = await debt();
    const before = await e.row();
    await db().updateTable("rider_card_debts").set({ status: "disputed" }).where("debt_id", "=", e.id).execute();
    await daily(before);
    expect(charges()).toBe(1);
  });
});

describe("the claim", () => {
  it("a try that ended between the reading and the claim: the daily try is refused", async () => {
    const d = await debt();
    const seen = { lastTryAt: (await d.row()).last_try_at };
    await nextRide();
    const claim = (s: { lastTryAt: Date | null }) => claimDebt(db(), d.id, "daily", `card_debt:${d.id}:1`, 60_000, sim.clock.now, s);
    expect(await claim(seen)).toBe(false);
    expect(await claim({ lastTryAt: (await d.row()).last_try_at })).toBe(true);
  });
});

describe("never charged twice", () => {
  const paths = { "next ride": nextRide, "Pay now": undefined, daily: undefined } as const;
  const run = (path: string, d: Debt, listed: Awaited<ReturnType<Debt["row"]>>) => (path === "daily" ? daily(listed) : path === "next ride" ? nextRide() : rider.post(`/rider/card-debts/${d.tripId}/pay`, { paymentMethodId: pm("own") }));
  const pairs = Object.keys(paths).flatMap((a) => Object.keys(paths).map((b) => [a, b] as const));
  it.each(pairs)("%s paid it, then %s with the row read before: one charge", async (first, second) => {
    fake.state.declineCharge = false;
    const d = await debt();
    const listed = await d.row();
    await run(first, d, listed);
    expect((await d.row()).status).toBe("paid");
    await run(second, d, listed);
    expect(charges()).toBe(1);
  });
  it.each(pairs)("%s and %s at the same moment: one charge", async (first, second) => {
    fake.state.declineCharge = false;
    const d = await debt();
    const listed = await d.row();
    await Promise.allSettled([run(first, d, listed), run(second, d, listed)]);
    await cardSweep(db(), at(1));
    expect((await d.row()).status).toBe("paid");
    expect(charges()).toBe(1);
  });
  it.each(["next ride", "daily"])("%s got no answer: the daily job sends the same payment again, never a second one", async (first) => {
    fake.state.declineCharge = false;
    const d = await debt();
    const listed = await d.row();
    fake.state.chargeOutages = 1;
    await Promise.allSettled([run(first, d, listed)]);
    await Promise.allSettled([daily(listed)]);
    for (const h of [1, 2, 26, 50]) await cardSweep(db(), at(h));
    expect((await d.row()).status).toBe("paid");
    expect(new Set(fake.ops("charge").map((c) => c["idempotencyKey"])).size).toBe(1);
  });
});
