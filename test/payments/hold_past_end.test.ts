import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { Sim, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * L-HOLD-PAST-END (payment audit 14): when Stripe does not say how long a hold lasts, 5 days are assumed. A ride that ends
 * after that is charged in full; the old hold may still be there, so it is given back first (never the charge AND the hold).
 * Leading session 2026-12-23 14:16: a hold that is still GOOD at Stripe is taken (captured), not given back and charged
 * anew; only a hold that is really gone (or whose capture Stripe refuses) leads to a new charge.
 */
const HOUR = 3_600_000;
const FARE = 10_000;
const fake = cardFake();
let sim: Sim;
let rider: Rider;
const db = () => sim.database.db;
const row = (id: string) => db().selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const alerts = async (id: string) => (await db().selectFrom("card_alerts").select("alert_key").where("trip_id", "=", id).execute()).map((a) => a.alert_key);
const place = async (tripId: string, amountMinor: number, purpose: string) => (await fake.card.hold({ amountMinor, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: `pm_card__${rider.id}`, metadata: { purpose, tripId }, idempotencyKey: `${purpose}:${tripId}` })).id;
const statusOf = (pi: string) => fake.holds.find((h) => h.id === pi)!.status;
/** What the job did with money, in order. */
const steps = () => fake.calls.filter((c) => ["cancel", "capture", "charge"].includes(c.op)).map((c) => c.op);

/** An ended card ride whose hold is past the end the server knows; at Stripe it is still held. */
async function ended(o: { free?: boolean; extraEnded?: boolean } = {}): Promise<{ id: string; pi: string; extra?: string }> {
  const id = (await rider.book()).tripId;
  const past = new Date(sim.clock.now.getTime() - HOUR);
  const pi = await place(id, FARE, "ride_fare");
  const end = o.free ? { status: "cancelled_by_rider", payment_status: "authorized" } : { status: "completed", payment_status: "captured" };
  await db().updateTable("trips").set({ ...end, ended_at: sim.clock.now, payment_method: "card", fare_minor: FARE, wallet_applied_minor: 0, payment_method_id: `pm_card__${rider.id}`, payment_intent_id: pi, hold_amount_minor: FARE, hold_expires_at: o.extraEnded ? new Date(sim.clock.now.getTime() + 48 * HOUR) : past, card_state: "held" } as never).where("trip_id", "=", id).execute();
  let extra: string | undefined;
  if (o.extraEnded) {
    extra = await place(id, 5_000, "ride_fare_extra");
    await db().insertInto("trip_card_holds").values({ payment_intent_id: extra, trip_id: id, change_id: "chg_1", amount_minor: 5_000, hold_expires_at: past, status: "held", created_at: past }).execute();
  }
  fake.calls.length = 0;
  return { id, pi, ...(extra ? { extra } : {}) };
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  await db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: "released" }).where("ended_at", "is", null).execute();
  fake.reset();
  setCardStripe(fake.api);
});

describe("a hold past the end the server knows", () => {
  it("still good at Stripe: the hold is taken (captured), no new charge, once", async () => {
    const { id, pi } = await ended();
    await cardSweep(db(), sim.clock.now);
    expect(steps()).toEqual(["capture"]);
    expect([fake.ops("capture")[0]?.["paymentIntentId"], fake.totalPaid(), Number((await row(id)).card_captured_minor), (await row(id)).card_state, await alerts(id)]).toEqual([pi, FARE, FARE, "captured", []]);
    await cardSweep(db(), new Date(sim.clock.now.getTime() + HOUR));
    expect(steps()).toEqual(["capture"]);
  });

  it("still listed at Stripe but the capture is refused: given back, then the whole price is charged, once", async () => {
    const { id, pi } = await ended();
    fake.state.refuseCapture = true;
    await cardSweep(db(), sim.clock.now);
    fake.state.refuseCapture = false;
    expect(steps()).toEqual(["capture", "cancel", "charge"]);
    expect([statusOf(pi), fake.totalPaid(), (await row(id)).card_state]).toEqual(["canceled", FARE, "captured"]);
  });

  it("a free cancel: given back, nothing charged", async () => {
    const { id, pi } = await ended({ free: true });
    await cardSweep(db(), sim.clock.now);
    expect([steps(), statusOf(pi), (await row(id)).card_state]).toEqual([["cancel"], "canceled", "released"]);
  });

  it("already gone at Stripe: only the charge, and no alert (it ran out as expected)", async () => {
    const { id, pi } = await ended();
    fake.holds.find((h) => h.id === pi)!.status = "canceled";
    await cardSweep(db(), sim.clock.now);
    expect([steps(), fake.totalPaid(), await alerts(id)]).toEqual([["charge"], FARE, []]);
  });

  it("taken by hand at Stripe: it counts as paid, nothing is charged again, one alert", async () => {
    const { id, pi } = await ended();
    Object.assign(fake.holds.find((h) => h.id === pi)!, { status: "succeeded", amountReceivedMinor: FARE });
    await cardSweep(db(), sim.clock.now);
    expect([steps(), Number((await row(id)).card_captured_minor), await alerts(id)]).toEqual([[], FARE, [`hold_outside:${pi}`]]);
  });

  it("Stripe does not answer: nothing is charged; the next run takes the hold", async () => {
    const { id } = await ended();
    fake.state.retrieveOutages = 1;
    await cardSweep(db(), sim.clock.now);
    expect([steps(), (await row(id)).card_state]).toEqual([[], "held"]);
    await cardSweep(db(), new Date(sim.clock.now.getTime() + HOUR));
    expect([steps(), Number((await row(id)).card_captured_minor)]).toEqual([["capture"], FARE]);
  });

  it("the capture is refused and the cancel fails: the card job tries the cancel again until it is gone; still one charge", async () => {
    const { pi } = await ended();
    fake.state.refuseCapture = true;
    fake.state.cancelOutages = 1;
    await cardSweep(db(), sim.clock.now);
    for (let h = 1; h <= 3; h++) await cardSweep(db(), new Date(sim.clock.now.getTime() + h * HOUR));
    expect([statusOf(pi), fake.totalPaid()]).toEqual(["canceled", FARE]);
  });

  it("an extra hold past its end is given back too", async () => {
    const { id, extra } = await ended({ extraEnded: true });
    await cardSweep(db(), sim.clock.now);
    expect(statusOf(extra!)).toBe("canceled");
    expect(fake.totalPaid()).toBe(FARE);
    expect((await db().selectFrom("trip_card_holds").select("status").where("trip_id", "=", id).execute()).map((x) => x.status)).toEqual(["released"]);
  });
});
