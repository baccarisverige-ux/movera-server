import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { cardSweep, renewHold, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACEHOLDER_CARD_ID } from "../../src/promotions/cards.js";
import { sweepPromotions } from "../../src/promotions/wire.js";
import { creditWallet } from "../../src/riders/wallet.js";
import { bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "../payments/cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * Plan job 3, moved to card (owner 2026-12-22: the discount is kept): a ride booked "pay in the car" with a promotion and
 * moved to card, whole rides over the HTTP API with the Stripe fake. Every card amount is what the receipt shows
 * (src/payments/cardPays.ts), the driver's money is as before, and the promotion's budget counts the discount once.
 */
const F = cardFake();
const HOLD = 1.2; // the zone's hold: price + 20 %
const FAR = { address: "Bromma", lat: 59.3544, lng: 17.9415 };
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
let promotionId: string;

const row = (tripId: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const lineOf = (lines: unknown) => -((lines as Json[]).filter((l) => l["code"] === "discount").reduce((s, l) => s + Number(l["amount"]["amountMinor"]), 0));
const lastHold = () => Number(F.ops("hold").at(-1)!["amountMinor"]);
const promo = async () => {
  const p = (await sql<{ paid_minor: string; held_minor: string }>`SELECT paid_minor, held_minor FROM promotions WHERE promotion_id = ${promotionId}`.execute(sim.db)).rows[0]!;
  return { paid: Number(p.paid_minor), held: Number(p.held_minor) };
};
const promoHold = async (tripId: string) => (await sql<{ state: string; amount_minor: string }>`SELECT state, amount_minor FROM promotion_holds WHERE trip_id = ${tripId}`.execute(sim.db)).rows[0]!;
const entries = async (tripId: string) =>
  (await sim.db.selectFrom("earnings_entries").select(["kind", "amount_minor", "gross_minor", "commission_minor", "cash_minor"]).where("trip_id", "=", tripId).orderBy("kind").execute()).map((e) => ({ kind: e.kind, amount: Number(e.amount_minor), gross: Number(e.gross_minor ?? 0), commission: Number(e.commission_minor ?? 0), cash: Number(e.cash_minor ?? 0) }));

async function start(): Promise<{ tripId: string; full: number; discount: number }> {
  await driver.moveTo(PLACES.nearSergels);
  const { tripId, quote } = await bookAndAccept(sim, rider, driver);
  const discount = quote["appliedDiscount"]?.["amount"]["amountMinor"] as number;
  expect(discount, "setup: the discount is shown").toBeGreaterThan(0);
  return { tripId, full: quote["total"]["amountMinor"] as number, discount };
}
async function toCard(tripId: string) {
  const res = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.trip(tripId))["version"], paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
async function finish(tripId: string) {
  await sim.advance(60);
  await driver.moveTo(PLACES.medborgar);
  await sim.advance(17 * 60);
  await driver.moveTo(PLACES.medborgar);
  const done = await driver.command(tripId, "complete");
  expect(done.status, JSON.stringify(done.body)).toBe(200);
}
const sweep = () => cardSweep(sim.db, sim.clock.now);
async function receiptPays(tripId: string): Promise<number> {
  const r = await rider.get(`/trips/${tripId}/receipt`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return Number(r.body["total"]["amountMinor"]) - lineOf(r.body["fareLines"]);
}
async function refund(tripId: string, amountMinor: number) {
  return owner.post(`/admin/trips/${tripId}/refund`, { amount: { amountMinor, currency: "SEK" }, reason: "test refund", expectedVersion: (await owner.trip(tripId))["version"] });
}
/** One whole ride moved to card after the driver took it. */
async function movedRide() {
  const r = await start();
  await toCard(r.tripId);
  await drive(driver, r.tripId, "in_trip");
  await finish(r.tripId);
  return r;
}

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, stripe: F.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
  const document = JSON.stringify({ promotions: { enabled: true }, moveraCredit: { enabled: true } });
  await sql`
    INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by) VALUES ('country_rules', 'standard-SE', 1, ${document}, now(), NULL)
    ON CONFLICT (doc, zone_id) DO UPDATE SET document = config_live.document || ${document}::jsonb`.execute(sim.db);
  forgetLiveDocuments();
  expect((await owner.get("/admin/promotions/cards")).status).toBe(200);
  const made = await owner.post("/admin/promotions", { country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", names: { sv: "Test", en: "Test", fr: "Test" }, texts: { sv: "10 %", en: "10 %", fr: "10 %" }, audience: "everyone", percentOff: 10, capMinor: 5000, ridesPerRider: 20, budgetMinor: 1_000_000, startsLocal: "2026-10-01T00:00", endsLocal: "2026-11-30T00:00", cardId: PLACEHOLDER_CARD_ID });
  promotionId = made.body["promotionId"] as string;
  expect((await owner.post(`/admin/promotions/${promotionId}/start`, { expectedVersion: made.body["version"] })).status).toBe(200);
});
beforeEach(() => F.reset());
/** A test that stopped half way leaves its ride open: ended here, so the next test's answer is its own. */
afterEach(async () => {
  const open = await sim.db.selectFrom("trips").select("trip_id").where("ended_at", "is", null).execute();
  for (const t of open) await owner.post(`/admin/trips/${t.trip_id}/cancel`, { reasonCode: "admin_other", note: "test", expectedVersion: (await owner.trip(t.trip_id))["version"] });
  osrm.set({ distance: 8000, duration: 1080 });
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
  await osrm.close();
});

describe("moved to card: the discount is kept", () => {
  for (const when of ["before", "after"] as const) {
    it(`moved ${when} boarding: hold, capture, receipt and invoice are one number; the driver as in the car; the budget counts it once`, async () => {
      const car = await start();
      await drive(driver, car.tripId, "in_trip");
      await finish(car.tripId);
      const carTrip = (await entries(car.tripId)).find((e) => e.kind === "trip")!;
      F.reset();
      const was = await promo();

      const { tripId, full, discount } = await start();
      if (when === "after") await drive(driver, tripId, "in_trip");
      await toCard(tripId);
      expect(lastHold(), "the hold").toBe(Math.ceil((full - discount) * HOLD));
      if (when === "before") await drive(driver, tripId, "in_trip");
      await finish(tripId);
      await sweep();

      const t = await row(tripId);
      expect(t.card_state).toBe("captured");
      expect(Number(t.fare_minor), "the price stays the full price").toBe(full);
      expect(F.totalPaid(), "the capture").toBe(full - discount);
      expect(await receiptPays(tripId), "the receipt").toBe(full - discount);
      const snap = await sim.db.selectFrom("trip_seller_snapshots").select("payment").where("trip_id", "=", tripId).executeTakeFirstOrThrow();
      expect((snap.payment as { paidByPromotionMinor: number }).paidByPromotionMinor, "the invoice: charged = price less this").toBe(discount);
      // The driver: one entry on the full price, the same share as in the car, and no credit on top.
      const got = await entries(tripId);
      expect(got.filter((e) => e.kind === "movera_credit")).toEqual([]);
      expect(got.filter((e) => e.kind === "trip")).toEqual([{ ...carTrip, cash: 0 }]);
      // The budget: counted once, nothing left on hold, and the clean-up job adds nothing.
      expect(await promoHold(tripId)).toMatchObject({ state: "counted", amount_minor: String(discount) });
      expect(await promo()).toEqual({ paid: was.paid + discount, held: was.held });
      await sweepPromotions(sim.db, new Date(sim.clock.now.getTime() + 10 * 60_000));
      expect((await promo()).paid).toBe(was.paid + discount);
      // The admin and the driver page show what was really paid.
      expect((await owner.trip(tripId))["moneySplit"]["riderPaid"]["amountMinor"]).toBe(full - discount);
      const page = await driver.get(`/driver/trips/${tripId}/details`);
      expect(page.status, JSON.stringify(page.body)).toBe(200);
      expect(JSON.stringify(page.body)).toContain(`"passengerPaid":{"amountMinor":${full - discount},`);
    });
  }

  it("ONE NUMBER: hold, renewed hold, extra hold, capture, debt and refund room follow the discount line", async () => {
    const { tripId, full, discount } = await start();
    await toCard(tripId);
    const first = Math.ceil((full - discount) * HOLD);
    expect(lastHold(), "hold").toBe(first);
    await renewHold(sim.db, F.card, (await row(tripId)) as never, sim.clock.now);
    expect(F.ops("hold")).toHaveLength(2);
    expect(lastHold(), "renewed hold").toBe(first);
    await drive(driver, tripId, "in_trip");

    osrm.set({ distance: 16000, duration: 2160 });
    const v = (await rider.trip(tripId))["version"];
    const quote = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: v, dropoff: FAR, stops: [] });
    expect(quote.status, JSON.stringify(quote.body)).toBeLessThan(300);
    const dearer = Number(quote.body["total"]["amountMinor"]);
    const line = lineOf(quote.body["fareLines"]);
    expect(line, "the new price keeps the line").toBe(discount);
    const extra = Math.ceil((dearer - line) * HOLD) - first;
    expect(extra, "setup: the new price is above the hold").toBeGreaterThan(0);
    expect(quote.body["cardHold"]["amount"]["amountMinor"], "the extra hold she is shown").toBe(extra);
    const changed = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, routeQuoteId: quote.body["routeQuoteId"] });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(lastHold(), "extra hold").toBe(extra);
    const asked = await driver.trip(tripId);
    if (asked["routeChange"]?.["status"] === "pending") {
      const yes = await driver.command(tripId, "route-change/accept", { changeId: asked["routeChange"]["changeId"] });
      expect(yes.status, JSON.stringify(yes.body)).toBe(200);
    }
    // The end, with every card answer refused: the debt is the same number.
    await sim.advance(60);
    await driver.moveTo(FAR);
    await sim.advance(30 * 60);
    await driver.moveTo(FAR);
    expect((await driver.command(tripId, "complete")).status).toBe(200);
    expect(Number((await row(tripId)).fare_minor)).toBe(dearer);
    F.state.refuseCapture = true;
    F.state.declineCharge = true;
    await sweep();
    const debt = await sql<{ amount_minor: string }>`SELECT amount_minor FROM rider_card_debts WHERE trip_id = ${tripId}`.execute(sim.db);
    expect(debt.rows.map((d) => Number(d.amount_minor)), "debt").toEqual([dearer - line]);
    expect(await receiptPays(tripId), "receipt").toBe(dearer - line);
    // The refund room is the same number.
    const tooMuch = await refund(tripId, dearer - line + 1);
    expect([tooMuch.status, tooMuch.body["reason"]], "refund room").toEqual([400, "refund_too_large"]);
    const all = await refund(tripId, dearer - line);
    expect(all.status, JSON.stringify(all.body)).toBe(201);
    expect((await row(tripId)).payment_status).toBe("refunded");
  });

  it("a part and then the rest go back to the card, never above what it paid, and nothing to the wallet", async () => {
    const { tripId, full, discount } = await movedRide();
    await sweep();
    const paid = full - discount;
    expect((await refund(tripId, 5_000)).status).toBe(201);
    expect((await refund(tripId, paid - 5_000 + 1)).body["reason"]).toBe("refund_too_large");
    expect((await refund(tripId, paid - 5_000)).status).toBe(201);
    const refunds = await sim.db.selectFrom("refunds").select(["amount_minor", "destination"]).where("trip_id", "=", tripId).execute();
    expect(refunds.reduce((s, r) => s + Number(r.amount_minor), 0)).toBe(paid);
    expect(refunds.map((r) => r.destination), "no part she could take to the wallet").toEqual(["card", "card"]);
    expect((await owner.trip(tripId))["moneySplit"]["riderPaid"]["amountMinor"]).toBe(0);
  });

  it("refunded in full before the card is taken: the card part is the lower amount and nothing is taken", async () => {
    const { tripId, full, discount } = await movedRide();
    expect((await refund(tripId, full - discount)).status).toBe(201);
    const refunds = await sim.db.selectFrom("refunds").select(["amount_minor", "destination"]).where("trip_id", "=", tripId).execute();
    expect(refunds.map((r) => [Number(r.amount_minor), r.destination])).toEqual([[full - discount, "card"]]);
    await sweep();
    expect(F.totalPaid()).toBe(0);
  });

  for (const [name, left] of [["a small wallet part", null], ["a wallet that leaves less than the discount", 700]] as const) {
    it(`${name}: wallet + card = what the receipt shows`, async () => {
      const { tripId, full, discount } = await start();
      const give = left === null ? 3_000 : full - left;
      await sim.db.transaction().execute((trx) => creditWallet(trx, rider.id, { amountMinor: give, currency: "SEK" }, null, sim.clock.now, "adjustment"));
      await drive(driver, tripId, "in_trip");
      const wallet = Number((await row(tripId)).wallet_applied_minor);
      expect(wallet, "setup: the wallet part was fixed at boarding").toBe(give);
      const off = Math.min(discount, full - wallet);
      const moved = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.trip(tripId))["version"], paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      await finish(tripId);
      await sweep();
      expect(F.totalPaid()).toBe(full - wallet - off);
      expect(await receiptPays(tripId)).toBe(full - off);
      expect(await promoHold(tripId)).toMatchObject({ state: "counted", amount_minor: String(off) });
      expect((await refund(tripId, full - off + 1)).body["reason"]).toBe("refund_too_large");
    });
  }

  it("rider and driver share a phone: the line is dropped at boarding and the card pays the full price", async () => {
    const { tripId, full } = await start();
    await toCard(tripId);
    const phone = (await sim.db.selectFrom("riders").select("phone").where("rider_id", "=", rider.id).executeTakeFirstOrThrow()).phone;
    await sim.db.updateTable("riders").set({ phone: (await sim.db.selectFrom("drivers").select("phone").where("driver_id", "=", driver.id).executeTakeFirstOrThrow()).phone }).where("rider_id", "=", rider.id).execute();
    try {
      await drive(driver, tripId, "in_trip");
    } finally {
      await sim.db.updateTable("riders").set({ phone }).where("rider_id", "=", rider.id).execute();
    }
    await finish(tripId);
    await sweep();
    expect(F.totalPaid()).toBe(full);
    expect(await receiptPays(tripId)).toBe(full);
    expect(await promoHold(tripId)).toMatchObject({ state: "released" });
  });

  it("a promotion step that failed at the end is counted later by the clean-up job", async () => {
    const { tripId, discount } = await movedRide();
    await sweep();
    const was = await promo();
    await sql`UPDATE promotion_holds SET state = 'held', settled_at = NULL WHERE trip_id = ${tripId}`.execute(sim.db);
    await sql`UPDATE promotions SET paid_minor = paid_minor - ${discount}, held_minor = held_minor + ${discount} WHERE promotion_id = ${promotionId}`.execute(sim.db);
    await sweepPromotions(sim.db, new Date(sim.clock.now.getTime() + 10 * 60_000));
    expect(await promoHold(tripId)).toMatchObject({ state: "counted", amount_minor: String(discount) });
    expect(await promo()).toEqual(was);
  });

  it("cancelled for free after the move: nothing is taken and the discount goes back to the budget", async () => {
    const was = await promo();
    const { tripId } = await start();
    await toCard(tripId);
    const res = await owner.post(`/admin/trips/${tripId}/cancel`, { reasonCode: "admin_other", note: "test", expectedVersion: (await owner.trip(tripId))["version"] });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    await sweep();
    expect(F.totalPaid()).toBe(0);
    expect(await promoHold(tripId)).toMatchObject({ state: "released" });
    expect(await promo()).toEqual(was);
  });

  it("a late cancel after the move: the card pays the whole fee, the discount never lowers it", async () => {
    const { tripId } = await start();
    await toCard(tripId);
    await drive(driver, tripId, "arrived");
    await sim.advance(6 * 60);
    const res = await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await sweep();
    const t = await row(tripId);
    expect(Number(t.fare_minor), "setup: there is a fee").toBeGreaterThan(0);
    expect(F.totalPaid()).toBe(Number(t.fare_minor));
    expect(await promoHold(tripId)).toMatchObject({ state: "released" });
  });
});
