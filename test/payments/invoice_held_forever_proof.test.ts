import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardOnReceipt, cardStillToCharge } from "../../src/payments/cardOnReceipt.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * L-INVOICE-HELD-FOREVER, point 5, PROOF ONLY (no repair in this branch): a card ride with nothing held (Movera credit
 * covered the price at booking), 70 kr credit and 30 kr on the card. Stripe is off for 8 days after its end. The card
 * job charges a ride without a hold only for 7 days after its end (src/payments/cardPays.ts NO_HOLD_CHARGE_MS); while
 * Stripe is off it does nothing (rideCard.ts cardSweep: no card flows = return). After that the 30 kr is neither paid
 * nor open (no card debt row): it stands in no row, and the invoice is made with it as if nothing were missing.
 * A red test here is the proof; the numbers go in REPORT-F.md (job F20).
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
const DAY = 86_400_000;
const trip = (id: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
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
  // The rule for rides without a hold was deployed before these rides.
  await sql`UPDATE schema_migrations SET applied_at = ${new Date(sim.clock.now.getTime() - 30 * DAY)} WHERE name = '0221_no_hold_charge_from.sql'`.execute(sim.db);
});

describe("L-INVOICE-HELD-FOREVER point 5 (proof)", () => {
  it("control: Stripe on, the 30 kr is charged on the saved card at once", async () => {
    const id = (await rider.book()).tripId;
    await sim.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_status: "captured", payment_method: "card", payment_method_id: `pm_card__${rider.id}`, fare_minor: 10_000, wallet_applied_minor: 7_000 }).where("trip_id", "=", id).execute();
    await cardSweep(sim.db, sim.clock.now);
    expect(fake.totalPaid()).toBe(3_000);
    expect(await cardOnReceipt(sim.db, await trip(id))).toEqual({ part: 3_000, paid: 3_000, open: 0 });
  });

  it("nothing held, Stripe off for 8 days: the 30 kr must stand somewhere (charged, or a card debt), never in no row", async () => {
    const id = (await rider.book()).tripId;
    const end = sim.clock.now;
    await sim.db.updateTable("trips").set({ status: "completed", ended_at: end, payment_status: "captured", payment_method: "card", payment_method_id: `pm_card__${rider.id}`, fare_minor: 10_000, wallet_applied_minor: 7_000 }).where("trip_id", "=", id).execute();
    setCardStripe(null);
    // While Stripe is off, the invoice waits (the card job still has to charge it).
    expect(await cardStillToCharge(sim.db, await trip(id), new Date(end.getTime() + DAY)), "day 1: the invoice waits").toBe(true);
    for (let day = 0; day <= 8; day++) await cardSweep(sim.db, new Date(end.getTime() + day * DAY));
    // Stripe is back on day 8.
    setCardStripe(fake.api);
    const day8 = new Date(end.getTime() + 8 * DAY + 3_600_000);
    await cardSweep(sim.db, day8);
    const t = await trip(id);
    const receipt = await cardOnReceipt(sim.db, t);
    const debts = await sim.db.selectFrom("rider_card_debts").select(["amount_minor", "status"]).where("trip_id", "=", id).execute();
    const stillToCharge = await cardStillToCharge(sim.db, t, day8);
    console.log("F20 point 5:", JSON.stringify({ charged: fake.totalPaid(), receipt, debts, stillToCharge, card_state: t.card_state }));
    expect(stillToCharge, "day 8: the invoice no longer waits").toBe(false);
    // The rule: what the card had to pay is paid or open, never neither.
    expect(receipt!.paid + receipt!.open, "paid + open = the card part").toBe(receipt!.part);
  });
});
