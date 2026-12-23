import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardStillToCharge } from "../../src/payments/cardOnReceipt.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * F22 5D (ANSWERS-F 19:52), row L-INVOICE-HELD-FOREVER point 5. The 7-day rule stays (a ride with nothing held is never
 * charged late, no debt, no refund change). At the 7-day edge a ride whose card part never came in gets ONE alert
 * (key card_part_never_charged:<trip>, detail = the trip id and the amount), and its invoice waits until an admin has
 * solved that alert: never an invoice that says paid when nothing came in.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
const MIN = 60_000;
const DAY = 86_400_000;
const TITLE = "The card part of a ride was never charged";
const at = (base: Date, ms: number) => new Date(base.getTime() + ms);
const trip = (id: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const alerts = (id: string) => sim.db.selectFrom("card_alerts").select(["alert_key", "title", "detail", "solved_at"]).where("trip_id", "=", id).where("alert_key", "like", "card_part_never_charged:%").execute();
const debts = (id: string) => sim.db.selectFrom("rider_card_debts").select("status").where("trip_id", "=", id).execute();

/** A paid card ride with nothing held: 100 kr, 70 kr credit, 30 kr on the card. */
async function bareRide(): Promise<{ id: string; end: Date }> {
  const id = (await rider.book()).tripId;
  const end = sim.clock.now;
  await sim.db.updateTable("trips").set({ status: "completed", ended_at: end, payment_status: "captured", payment_method: "card", payment_method_id: `pm_card__${rider.id}`, fare_minor: 10_000, wallet_applied_minor: 7_000 }).where("trip_id", "=", id).execute();
  return { id, end };
}
async function stripeOffPast7Days(end: Date) {
  setCardStripe(null);
  for (let day = 0; day <= 7; day++) await cardSweep(sim.db, at(end, day * DAY));
  await cardSweep(sim.db, at(end, 7 * DAY + 2 * MIN));
}
const deployedAt = (d: Date) => sql`UPDATE schema_migrations SET applied_at = ${d} WHERE name = '0221_no_hold_charge_from.sql'`.execute(sim.db);

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  owner = await sim.owner();
  await sim.driver(0, PLACES.nearSergels);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  await sim.db.updateTable("trips").set({ card_state: null, payment_method: "cash" }).where("payment_method", "=", "card").execute();
  await sim.db.deleteFrom("card_job_failures").execute();
  await deployedAt(at(sim.clock.now, -30 * DAY));
});

describe("5D: at the 7-day edge, one alert per ride whose card part never came in; the invoice waits for an admin", () => {
  it("Stripe off for 8 days: one alert (trip id and 30 kr), never twice; never charged, no debt; the invoice waits until an admin solves it", async () => {
    const { id, end } = await bareRide();
    await stripeOffPast7Days(end);
    for (let h = 1; h <= 3; h++) await cardSweep(sim.db, at(end, 7 * DAY + h * 3_600_000));
    const a = await alerts(id);
    expect(a.map((x) => [x.alert_key, x.title, x.solved_at])).toEqual([[`card_part_never_charged:${id}`, TITLE, null]]);
    expect(a[0]!.detail).toContain(id);
    expect(a[0]!.detail).toMatch(/30/);
    const day8 = at(end, 8 * DAY);
    expect(await cardStillToCharge(sim.db, await trip(id), day8), "the invoice waits for the admin").toBe(true);
    setCardStripe(fake.api);
    await cardSweep(sim.db, at(end, 8 * DAY + 2 * MIN));
    expect([fake.totalPaid(), await debts(id)], "never charged late, no debt").toEqual([0, []]);
    const closed = await owner.post(`/admin/payments/card-alerts/${encodeURIComponent(`card_part_never_charged:${id}`)}/close`, { note: "checked" });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(await cardStillToCharge(sim.db, await trip(id), day8), "solved: the invoice can be made").toBe(false);
    await cardSweep(sim.db, at(end, 9 * DAY));
    expect((await alerts(id)).map((x) => x.solved_at !== null), "never a second alert").toEqual([true]);
  });

  it("charged in its window: no alert, the invoice does not wait", async () => {
    const { id, end } = await bareRide();
    await cardSweep(sim.db, at(end, MIN));
    expect(fake.totalPaid()).toBe(3_000);
    await cardSweep(sim.db, at(end, 7 * DAY + 2 * MIN));
    expect(await alerts(id)).toEqual([]);
    expect(await cardStillToCharge(sim.db, await trip(id), at(end, 8 * DAY))).toBe(false);
  });

  it("refunded in full before the edge: no alert", async () => {
    const { id, end } = await bareRide();
    await sim.db.updateTable("trips").set({ refunded_minor: 10_000, payment_status: "refunded" }).where("trip_id", "=", id).execute();
    await stripeOffPast7Days(end);
    expect(await alerts(id)).toEqual([]);
  });

  it("ended before the 7-day rule was deployed: no alert, the invoice as today (it does not wait)", async () => {
    const { id, end } = await bareRide();
    await deployedAt(at(end, MIN));
    await stripeOffPast7Days(end);
    expect(await alerts(id)).toEqual([]);
    expect(await cardStillToCharge(sim.db, await trip(id), at(end, 8 * DAY))).toBe(false);
  });

  it("inside the 7 days with Stripe off: no alert yet, the invoice waits as today", async () => {
    const { id, end } = await bareRide();
    setCardStripe(null);
    await cardSweep(sim.db, at(end, 3 * DAY));
    expect(await alerts(id)).toEqual([]);
    expect(await cardStillToCharge(sim.db, await trip(id), at(end, 3 * DAY))).toBe(true);
  });
});

describe("L-7-DAYS: the charge got no answer until the 7 days were over", () => {
  const HOUR = 3_600_000;
  const states = async (id: string) => (await sim.db.selectFrom("card_ops").select("status").where("ref_id", "=", id).where("kind", "=", "charge").execute()).map((o) => o.status);
  /** Every charge of the 7 days has no answer; `made` = Stripe did make the first one. */
  async function unanswered(made: boolean) {
    const { id, end } = await bareRide();
    const real = fake.card.charge;
    let first = made;
    fake.card.charge = async (i) => {
      if (first) await real(i);
      first = false;
      throw new Error("no answer");
    };
    try {
      await cardSweep(sim.db, at(end, MIN));
    } finally {
      fake.card.charge = real;
    }
    expect(await states(id), "setup").toEqual(["pending"]);
    return { id, end };
  }

  it("Stripe did make it: the ride is paid by it, nothing is charged again, no alert, no debt", async () => {
    const { id, end } = await unanswered(true);
    await cardSweep(sim.db, at(end, 7 * DAY + 2 * HOUR));
    expect([fake.totalPaid(), fake.ops("charge").length]).toEqual([3_000, 1]);
    expect([(await trip(id)).card_state, Number((await trip(id)).card_captured_minor), await states(id)]).toEqual(["captured", 3_000, ["done"]]);
    expect([await alerts(id), await debts(id)]).toEqual([[], []]);
  });

  it("Stripe never made it: closed and never sent late, no debt, and the admin gets the one alert", async () => {
    const { id, end } = await unanswered(false);
    await cardSweep(sim.db, at(end, 7 * DAY + 2 * HOUR));
    await cardSweep(sim.db, at(end, 9 * DAY));
    expect([fake.totalPaid(), await states(id), await debts(id), (await trip(id)).card_state]).toEqual([0, ["declined"], [], null]);
    expect((await alerts(id)).map((a) => a.alert_key)).toEqual([`card_part_never_charged:${id}`]);
  });

  it("Stripe still does not answer: nothing is decided; asked again later", async () => {
    const { id, end } = await unanswered(true);
    const real = fake.card.findIntentByOp;
    fake.card.findIntentByOp = async () => { throw new Error("no answer"); };
    try {
      await cardSweep(sim.db, at(end, 7 * DAY + 2 * HOUR));
    } finally {
      fake.card.findIntentByOp = real;
    }
    expect([await states(id), await alerts(id)]).toEqual([["pending"], []]);
    await cardSweep(sim.db, at(end, 8 * DAY));
    expect([(await trip(id)).card_state, fake.totalPaid()]).toEqual(["captured", 3_000]);
  });
});
