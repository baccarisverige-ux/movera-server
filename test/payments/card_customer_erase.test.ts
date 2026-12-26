import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { StripeRefused } from "../../src/payments/stripe.js";
import { Sim, type Admin, type Rider } from "../e2e/harness.js";
import { insertRider, insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * Fable research M6 (2026-12-15, plan step 11, GDPR): erasing a rider's account now also deletes her Stripe customer
 * (and with it her saved cards at Stripe). The erase queues a card job row (no Stripe call inside the erase
 * transaction); the card job deletes the customer at Stripe with no transaction open, then removes the customer row and
 * marks her cards removed. A rider with an open card debt or a held ride keeps the customer until that is settled.
 */
const fake = cardFake();
let sim: Sim;
let owner: Admin;
const db = () => sim.database.db;
const DAY = 86_400_000;

async function eraseOn() {
  await db().deleteFrom("config_live").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
  await db().insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 99, document: JSON.stringify({ country: "SE", accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } }), published_at: sim.clock.now, published_by: null }).execute();
}
/** A rider with a saved card (so a Stripe customer), who asked to delete her account 31 days ago. */
async function cardRiderAskingDeletion(n: 0 | 1 | 2): Promise<{ rider: Rider; customer: string }> {
  const rider = await sim.rider(n);
  const pm = `pm_card__${rider.id}`;
  expect((await rider.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBe(201);
  const customer = (await db().selectFrom("rider_stripe_customers").select("customer_id").where("rider_id", "=", rider.id).executeTakeFirstOrThrow()).customer_id;
  expect((await rider.post("/account/deletion", {})).status).toBe(202);
  await db().updateTable("riders").set({ deletion_requested_at: new Date(sim.clock.now.getTime() - 31 * DAY) }).where("rider_id", "=", rider.id).execute();
  return { rider, customer };
}
const runCardJob = async () => (await import("../../src/payments/cardErase.js")).eraseStripeCustomers(db(), sim.clock.now);
const customerRow = (riderId: string) => db().selectFrom("rider_stripe_customers").select("customer_id").where("rider_id", "=", riderId).executeTakeFirst();

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
  await eraseOn();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(() => {
  fake.reset();
  setCardStripe(fake.api);
});

describe("M6: erasing a rider deletes her Stripe customer", () => {
  it("erase, then the card job: one customer delete at Stripe; the customer row is gone and her cards are removed", async () => {
    const { rider, customer } = await cardRiderAskingDeletion(0);
    await eraseDueAccounts(db(), sim.clock.now);
    expect(fake.ops("customer_delete")).toEqual([]); // never inside the erase transaction
    await runCardJob();
    expect(fake.ops("customer_delete")).toEqual([{ op: "customer_delete", id: customer }]);
    expect(await customerRow(rider.id)).toBeUndefined();
    const cards = await db().selectFrom("rider_cards").select("removed_at").where("rider_id", "=", rider.id).execute();
    expect(cards.length).toBeGreaterThan(0);
    expect(cards.every((c) => c.removed_at !== null)).toBe(true);
    // Once only.
    await runCardJob();
    expect(fake.ops("customer_delete")).toHaveLength(1);
  });
  it("with an open card debt: no delete until the debt is paid", async () => {
    const { rider, customer } = await cardRiderAskingDeletion(1);
    const tripId = (await db().selectFrom("trips").select("trip_id").limit(1).executeTakeFirst())?.trip_id ?? (await (await sim.rider(2)).book()).tripId;
    await db().insertInto("rider_card_debts").values({ debt_id: `cdb_erase_${rider.id}`, rider_id: rider.id, trip_id: tripId, currency: "SEK", amount_minor: 500, payment_method_id: `pm_card__${rider.id}`, retries: 0, next_retry_at: new Date(sim.clock.now.getTime() + DAY), status: "open", created_at: sim.clock.now, paid_at: null }).onConflict((oc) => oc.column("trip_id").doNothing()).execute();
    await eraseDueAccounts(db(), sim.clock.now);
    await runCardJob();
    expect(fake.ops("customer_delete")).toEqual([]);
    expect(await customerRow(rider.id)).toEqual({ customer_id: customer });
    await db().updateTable("rider_card_debts").set({ status: "paid", paid_at: sim.clock.now, next_retry_at: null }).where("rider_id", "=", rider.id).execute();
    await runCardJob();
    expect(fake.ops("customer_delete")).toEqual([{ op: "customer_delete", id: customer }]);
  });
  it("Fable follow-ups: a failed Stripe delete waits for the card job's back-off, then succeeds once; the erased rider's card rows keep no card details", async () => {
    await db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
    const { rider, customer } = await cardRiderAskingDeletion(2);
    await eraseDueAccounts(db(), sim.clock.now);
    fake.state.deleteOutages = 1;
    await runCardJob();
    const failure = await db().selectFrom("card_job_failures").select(["tries", "next_try_at"]).where("ref_id", "=", `customer_delete:${rider.id}`).executeTakeFirst();
    expect(failure?.tries).toBe(1);
    expect(failure!.next_try_at.getTime()).toBeGreaterThan(sim.clock.now.getTime());
    await runCardJob(); // still backed off: no second call
    expect(fake.ops("customer_delete").filter((c) => c["id"] === customer)).toHaveLength(1);
    const later = new Date(sim.clock.now.getTime() + 10 * 60_000);
    expect(await (await import("../../src/payments/cardErase.js")).eraseStripeCustomers(db(), later)).toBe(1);
    expect(fake.ops("customer_delete").filter((c) => c["id"] === customer)).toHaveLength(2);
    expect(await customerRow(rider.id)).toBeUndefined();
    const cards = await db().selectFrom("rider_cards").select(["brand", "last4", "exp_month", "exp_year", "consent_text"]).where("rider_id", "=", rider.id).execute();
    expect(cards.length).toBeGreaterThan(0);
    for (const c of cards) expect(c).toEqual({ brand: "", last4: "0000", exp_month: null, exp_year: null, consent_text: null });
  });
});

describe("v0.18.230 erased rider with an unpaid card debt (contract.json#debtWallet.erasedRider): write-off, then the card data goes", () => {
  const job = async (at: Date) => (await import("../../src/jobs/cardSweep.js")).cardJobRun(db(), at);
  /** A fresh rider with a saved card + Stripe customer and a next_payment card debt (daily tries over), asked deletion 31 days ago, then erased. */
  async function erasedWithDebt() {
    await db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
    const riderId = await insertRider(db());
    const pm = `pm_card__${riderId}`;
    const customer = `cus_${riderId}`;
    await db().insertInto("rider_stripe_customers").values({ rider_id: riderId, customer_id: customer, created_at: sim.clock.now }).execute();
    await db().insertInto("rider_cards").values({ payment_method_id: pm, rider_id: riderId, brand: "visa", last4: "4242", created_at: sim.clock.now, removed_at: null, consent_at: sim.clock.now }).execute();
    const tripId = await insertTrip(db(), riderId, { status: "completed" });
    await db().updateTable("trips").set({ ended_at: sim.clock.now, zone_id: "Z001", card_state: "debt" }).where("trip_id", "=", tripId).execute();
    const debtId = `cdb_wo_${riderId}`;
    await db().insertInto("rider_card_debts").values({ debt_id: debtId, rider_id: riderId, trip_id: tripId, currency: "SEK", amount_minor: 800, payment_method_id: pm, retries: 8, next_retry_at: null, status: "next_payment", created_at: sim.clock.now, paid_at: null }).execute();
    await db().updateTable("riders").set({ deletion_requested_at: new Date(sim.clock.now.getTime() - 31 * DAY) }).where("rider_id", "=", riderId).execute();
    await eraseDueAccounts(db(), sim.clock.now);
    expect((await db().selectFrom("riders").select("erased_at").where("rider_id", "=", riderId).executeTakeFirstOrThrow()).erased_at).not.toBeNull();
    return { rider: { id: riderId }, customer, debtId, pm };
  }

  it("test 4: one card job run writes the debt off, detaches the card once, deletes the customer once; card rows emptied; a replay calls Stripe again for nothing", async () => {
    const { rider, customer, debtId, pm } = await erasedWithDebt();
    await runCardJob();
    expect(fake.ops("customer_delete")).toEqual([]); // the debt still blocks the erase before the write-off step
    await job(sim.clock.now);
    expect(await db().selectFrom("rider_card_debts").select(["status", "written_off_by"] as never).where("debt_id", "=", debtId).executeTakeFirstOrThrow()).toEqual({ status: "written_off", written_off_by: "system:erased_rider" });
    expect(fake.ops("detach")).toEqual([{ op: "detach", id: pm }]);
    expect(fake.ops("customer_delete")).toEqual([{ op: "customer_delete", id: customer }]);
    expect(fake.calls.findIndex((c) => c.op === "detach")).toBeLessThan(fake.calls.findIndex((c) => c.op === "customer_delete"));
    expect(await customerRow(rider.id)).toBeUndefined();
    for (const c of await db().selectFrom("rider_cards").select(["brand", "last4", "removed_at"]).where("rider_id", "=", rider.id).execute()) expect(c).toMatchObject({ brand: "", last4: "0000", removed_at: expect.any(Date) });
    await job(new Date(sim.clock.now.getTime() + 60_000));
    expect(fake.ops("detach")).toHaveLength(1);
    expect(fake.ops("customer_delete")).toHaveLength(1);
  });

  for (const [label, error] of [
    ["a 400 refusal (already detached / resource_missing)", () => new StripeRefused("resource_missing")],
    ["any other error (a 404 the client cannot tell apart)", () => new Error("No such PaymentMethod")],
  ] as const) {
    it(`test 11: detach answers ${label}: treated as done, the customer delete still runs, no retry loop`, async () => {
      const original = fake.card.detachPaymentMethod;
      fake.card.detachPaymentMethod = async (id: string) => {
        fake.calls.push({ op: "detach", id });
        throw error();
      };
      try {
        const { rider, customer, pm } = await erasedWithDebt();
        await job(sim.clock.now);
        expect(fake.ops("detach")).toEqual([{ op: "detach", id: pm }]);
        expect(fake.ops("customer_delete")).toEqual([{ op: "customer_delete", id: customer }]);
        expect(await customerRow(rider.id)).toBeUndefined();
        expect(await db().selectFrom("card_ops").select("status").where("op_key", "=", `pm_detach:${pm}`).executeTakeFirst()).not.toEqual({ status: "pending" });
        expect(await db().selectFrom("card_job_failures").select("ref_id").where("ref_id", "like", `%${rider.id}%`).execute()).toEqual([]);
        for (let i = 1; i <= 3; i++) await job(new Date(sim.clock.now.getTime() + i * 15 * 60_000));
        expect(fake.ops("detach")).toHaveLength(1);
        expect(fake.ops("customer_delete")).toHaveLength(1);
      } finally {
        fake.card.detachPaymentMethod = original;
      }
    });
  }
});
