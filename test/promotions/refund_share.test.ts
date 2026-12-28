import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { creditWallet } from "../../src/riders/wallet.js";
import { countDay } from "../../src/admin/kpis.js";
import { reverseMoveraCredit } from "../../src/finance/moveraCredit.js";
import { payoutLines } from "../../src/admin/payouts.js";
import { handleCardEvent } from "../../src/payments/cardEvents.js";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACEHOLDER_CARD_ID } from "../../src/promotions/cards.js";
import { bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Rider } from "../e2e/harness.js";
import { cardFake } from "../payments/cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * v0.18.242 (contract.json#finish.refund.driverShare, src/finance/driverCarried.ts): EVERYTHING a refund or a lost card dispute
 * takes from the driver, as one total: the change of his payout for the ride, by the server's own payout sum (adjustments
 * AND movera_credit entries). From the driver = his share x that money / what she paid; Movera carries it = nothing.
 * Red before: 10 of the first 28 (Movera's credit was taken on top, or the share was worked out on the full price).
 */
const F = cardFake();
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
let promotionId: string;

const row = (tripId: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const entries = async (tripId: string) =>
  (await sim.db.selectFrom("earnings_entries").select(["kind", "amount_minor", "gross_minor", "commission_minor", "cash_minor"]).where("trip_id", "=", tripId).orderBy("kind").execute()).map((e) => ({ kind: e.kind, amount: Number(e.amount_minor), gross: Number(e.gross_minor ?? 0), commission: Number(e.commission_minor ?? 0), cash: Number(e.cash_minor ?? 0) }));

async function start(discounted = true): Promise<{ tripId: string; full: number; discount: number }> {
  await driver.moveTo(PLACES.nearSergels);
  const { tripId, quote } = await bookAndAccept(sim, rider, driver);
  const discount = (quote["appliedDiscount"]?.["amount"]["amountMinor"] ?? 0) as number;
  if (discounted) expect(discount, "setup: the discount is shown").toBeGreaterThan(0);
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
async function refund(tripId: string, amountMinor: number, reasonCode: "driver_fault" | "movera_fault") {
  return owner.post(`/admin/trips/${tripId}/refund`, { amount: { amountMinor, currency: "SEK" }, reason: "test refund", reasonCode, expectedVersion: (await owner.trip(tripId))["version"] });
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
  const made = await owner.post("/admin/promotions", { country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", names: { sv: "Test", en: "Test", fr: "Test" }, texts: { sv: "10 %", en: "10 %", fr: "10 %" }, audience: "everyone", percentOff: 10, capMinor: 5000, ridesPerRider: 100, budgetMinor: 1_000_000, startsLocal: "2026-10-01T00:00", endsLocal: "2026-11-30T00:00", cardId: PLACEHOLDER_CARD_ID });
  promotionId = made.body["promotionId"] as string;
  expect((await owner.post(`/admin/promotions/${promotionId}/start`, { expectedVersion: made.body["version"] })).status).toBe(200);
});
beforeEach(() => F.reset());
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
  await osrm.close();
});

type How = "car" | "card";
/** A whole ride, paid in the car or moved to card; what she paid and what the driver earned on it. */
async function ride(how: How, discounted: boolean) {
  await sql`UPDATE promotions SET status = ${discounted ? "running" : "paused"}, paused_reason = NULL WHERE promotion_id = ${promotionId}`.execute(sim.db);
  const r = await start(discounted);
  if (how === "card") await toCard(r.tripId);
  await drive(driver, r.tripId, "in_trip");
  await finish(r.tripId);
  await sweep();
  const t = await row(r.tripId);
  const paid = how === "card" ? F.totalPaid() : Number(t.cash_collected_minor);
  expect(paid, "setup: what she paid").toBe(r.full - r.discount);
  return { tripId: r.tripId, paid, share: Number(t.driver_earnings_minor), intent: t.payment_intent_id };
}
/** What the ride gives the driver in his payouts now; and the two kinds of entries that move it. */
async function payout(tripId: string) {
  const e = await entries(tripId);
  const sum = (kind: string) => e.filter((x) => x.kind === kind).reduce((s, x) => s + x.amount, 0);
  return { total: payoutLines(e.map((x) => ({ kind: x.kind, amountMinor: x.amount, cashMinor: x.cash, waitingMinor: 0 }))).amountMinor, adjustment: sum("adjustment"), credit: sum("movera_credit") };
}
async function measure(name: string, r: { tripId: string }, right: number, act: () => Promise<void>) {
  const a = await payout(r.tripId);
  await act();
  const b = await payout(r.tripId);
  expect(a.total - b.total, name).toBe(right);
  // The admin's page: what she paid in the end, his one number, and Movera the rest.
  const t = await row(r.tripId);
  const split = (await owner.trip(r.tripId))["moneySplit"];
  const tip = Number((t.tip as { amount?: { amountMinor?: number } } | null)?.amount?.amountMinor ?? 0);
  const debt = Number(split["debtCollected"]["amountMinor"]);
  const cash = t.payment_method === "cash" ? Number(t.cash_collected_minor) + Number(t.wallet_applied_minor) : F.totalPaid() + Number(t.wallet_applied_minor);
  expect(split["riderPaid"]["amountMinor"], `${name}: "Paid by the rider"`).toBe(cash + tip - Number(t.refunded_minor));
  expect(split["driverTotal"]["amountMinor"], `${name}: the driver's one number`).toBe(Number(t.driver_earnings_minor) + Number(t.pickup_pay_minor ?? 0) + Number(t.driver_bonus_minor ?? 0) + tip - right);
  expect(split["movera"]["amountMinor"], `${name}: "Movera keeps"`).toBe(split["riderPaid"]["amountMinor"] - split["driverTotal"]["amountMinor"] - debt);
}
async function measureTotal(r: { tripId: string }, right: number, act: () => Promise<void>) {
  const a = await payout(r.tripId);
  await act();
  expect(a.total - (await payout(r.tripId)).total).toBe(right);
}

for (const how of ["car", "card"] as const) {
  describe(how === "car" ? "paid in the car" : "moved to card", () => {
    for (const discounted of [true, false])
      for (const reason of ["driver_fault", "movera_fault"] as const)
        for (const size of ["full", "half", "two halves"] as const) {
          const name = `${how} | ${discounted ? "discount" : "no discount"} | ${reason} | ${size}`;
          it(name, async () => {
            const r = await ride(how, discounted);
            const half = Math.round(r.paid / 2);
            const parts = size === "full" ? [r.paid] : size === "half" ? [half] : [half, r.paid - half];
            const back = parts.reduce((s, x) => s + x, 0);
            await measure(name, r, reason === "driver_fault" ? Math.round((r.share * back) / r.paid) : 0, async () => {
              for (const p of parts) expect((await refund(r.tripId, p, reason)).status).toBe(201);
            });
            expect((await row(r.tripId)).payment_status).toBe(size === "half" ? "partially_refunded" : "refunded");
          });
        }
  });
}

describe("a lost card dispute", () => {
  for (const discounted of [true, false])
    for (const size of ["full", "half"] as const) {
      const name = `card | ${discounted ? "discount" : "no discount"} | lost dispute | ${size}`;
      it(name, async () => {
        const r = await ride("card", discounted);
        const amount = size === "full" ? r.paid : Math.round(r.paid / 2);
        const o = { id: `dp_${r.tripId}`, amount, currency: "sek", payment_intent: r.intent };
        await measure(name, r, Math.round((r.share * amount) / r.paid), async () => {
          for (const [type, status] of [["created", "needs_response"], ["closed", "lost"]] as const)
            await sim.db.transaction().execute((trx) => handleCardEvent(trx, { type: `charge.dispute.${type}`, data: { object: { ...o, status } } }, sim.clock.now));
        });
      });
    }
});

describe("together, never twice", () => {
  const lose = async (r: { tripId: string; intent: string | null }, amount: number, id = "1") => {
    const o = { id: `dp_${r.tripId}_${id}`, amount, currency: "sek", payment_intent: r.intent };
    for (const [type, status] of [["created", "needs_response"], ["closed", "lost"]] as const)
      await sim.db.transaction().execute((trx) => handleCardEvent(trx, { type: `charge.dispute.${type}`, data: { object: { ...o, status } } }, sim.clock.now));
  };
  const back = async (tripId: string, amount: number, who: "driver_fault" | "movera_fault" = "driver_fault") => {
    const res = await refund(tripId, amount, who);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  };

  for (const how of ["car", "card"] as const)
    it(`${how}: five odd parts take exactly his whole share`, async () => {
      const r = await ride(how, true);
      const parts = [33, 3_333, 6_107, 1];
      await measure("parts", r, r.share, async () => {
        for (const p of [...parts, r.paid - parts.reduce((s, x) => s + x, 0)]) await back(r.tripId, p);
      });
    });

  it("in the car: Movera carries one part and the driver the other: only his part counts, and the credit stays", async () => {
    const r = await ride("car", true);
    const half = Math.round(r.paid / 2);
    await measure("mixed", r, Math.round((r.share * half) / r.paid), async () => {
      await back(r.tripId, half);
      await back(r.tripId, r.paid - half, "movera_fault");
    });
    expect((await payout(r.tripId)).credit).toBeGreaterThan(0);
  });

  it("an old fee collected with the ride: all of it back takes exactly his share; the fee part takes nothing", async () => {
    const r = await ride("car", true);
    const t = await row(r.tripId);
    const line = { code: "outstanding_fee", amount: { amountMinor: 5_000, currency: "SEK" } };
    await sim.db.updateTable("trips").set({ fare_minor: Number(t.fare_minor) + 5_000, cash_collected_minor: Number(t.cash_collected_minor) + 5_000, fare_lines: JSON.stringify([...(t.fare_lines as unknown[]), line]) }).where("trip_id", "=", r.tripId).execute();
    await measure("the ride", r, r.share, () => back(r.tripId, r.paid));
    const before = await payout(r.tripId);
    await back(r.tripId, 5_000);
    expect((await payout(r.tripId)).total).toBe(before.total);
    expect((await row(r.tripId)).payment_status).toBe("refunded");
  });

  for (const how of ["car", "card"] as const)
    it(`${how}: a wallet part counts as paid: a full refund takes his share once`, async () => {
      const empty = () => sim.db.updateTable("rider_wallets").set({ balance_minor: 0 }).where("rider_id", "=", rider.id).execute();
      await empty(); // the refund below gives her credit back (payment audit 9)
      await sim.db.transaction().execute((trx) => creditWallet(trx, rider.id, { amountMinor: 3_000, currency: "SEK" }, null, sim.clock.now, "adjustment"));
      await sql`UPDATE promotions SET status = 'running', paused_reason = NULL WHERE promotion_id = ${promotionId}`.execute(sim.db);
      const s = await start(true);
      if (how === "card") await toCard(s.tripId);
      await drive(driver, s.tripId, "in_trip");
      await finish(s.tripId);
      await sweep();
      const t = await row(s.tripId);
      expect(Number(t.wallet_applied_minor), "setup").toBe(3_000);
      await measure("wallet", s, Number(t.driver_earnings_minor), () => back(s.tripId, s.full - s.discount));
      await empty();
    });

  it("a tip is never touched, also by a refund and then a lost dispute", async () => {
    const r = await ride("card", true);
    await sim.db.updateTable("trips").set({ tip: JSON.stringify({ amount: { amountMinor: 2_000, currency: "SEK" }, method: "card" }) }).where("trip_id", "=", r.tripId).execute();
    await measure("tip", r, r.share, async () => {
      await back(r.tripId, r.paid);
      await lose(r, r.paid);
      await lose(r, r.paid, "2");
    });
  });

  it("a lost dispute after a refund of the same money, or after a half: his share, never more", async () => {
    const a = await ride("card", true);
    await measure("all refunded, then lost", a, a.share, async () => {
      await back(a.tripId, a.paid);
      await lose(a, a.paid);
    });
    F.reset();
    const b = await ride("card", true);
    const half = Math.round(b.paid / 2);
    await measure("half refunded, the other half lost", b, b.share, async () => {
      await back(b.tripId, half);
      await lose(b, b.paid - half);
    });
  });

  it("a share held in a card transfer: the same total, the held part first", async () => {
    const r = await ride("card", true);
    const held = 10_000;
    const payoutId = `pyt_share_${r.tripId.slice(-8)}`;
    await sim.db.insertInto("payouts").values({ payout_id: payoutId, driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: held, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "paid", period_start: new Date("2026-10-12T00:00:00Z"), period_end: new Date("2026-10-13T00:00:00Z"), created_at: sim.clock.now } as never).execute();
    await sim.db.insertInto("card_transfer_items").values({ payout_id: payoutId, trip_id: r.tripId, driver_id: driver.id, currency: "SEK", amount_minor: held, held: true, hold_reason: "unsettled", created_at: sim.clock.now } as never).execute();
    const before = await payout(r.tripId);
    await lose(r, r.paid);
    const item = await sim.db.selectFrom("card_transfer_items").select(["forfeited_minor", "outcome"]).where("payout_id", "=", payoutId).executeTakeFirstOrThrow();
    expect([Number(item.forfeited_minor), item.outcome]).toEqual([held, "forfeited"]);
    expect(before.total - (await payout(r.tripId)).total).toBe(r.share - held);
    // A refund of the same money after it takes nothing more.
    const after = await payout(r.tripId);
    const res = await refund(r.tripId, 1, "driver_fault");
    expect(res.body["reason"], "the lost money is off the refund room").toBe("refund_too_large");
    expect((await payout(r.tripId)).total).toBe(after.total);
  });

  /** Every place that shows the driver's money, and the day numbers of the ride's zone. */
  async function shown(tripId: string) {
    const item = ((await driver.get("/driver/trips?limit=5")).body["items"] as Array<Record<string, unknown>>).find((x) => x["tripId"] === tripId)!;
    const week = ((await driver.get("/driver/earnings?period=week")).body["periods"] as Array<Record<string, { amountMinor: number }>>).at(-1)!;
    const year = await owner.get(`/admin/finance/driver-income?year=${sim.clock.now.getUTCFullYear()}`);
    expect(year.status, JSON.stringify(year.body)).toBe(200);
    const income = (year.body["items"] as Array<Record<string, { amountMinor: number }>>).reduce((s, x) => ({ net: s.net + x["netEarnings"]!.amountMinor, cash: s.cash + x["cashCollectedByDriver"]!.amountMinor }), { net: 0, cash: 0 });
    const zone = await sim.db.selectFrom("zones").selectAll().where("zone_id", "=", "Z001").executeTakeFirstOrThrow();
    const day = await countDay(sim.db, zone as never, new Intl.DateTimeFormat("sv-SE", { timeZone: zone.time_zone }).format((await row(tripId)).ended_at!));
    return { list: (item["earned"] as { amountMinor: number }).amountMinor, page: (await driver.get(`/driver/trips/${tripId}/details`)).body["summary"]["earnings"]["amountMinor"] as number, weekNet: week["net"]!.amountMinor, weekCash: week["cashCollected"]!.amountMinor, yearNet: income.net, yearCash: income.cash, dayPromotion: day.promotionCost, dayMovera: day.moveraEarnings };
  }

  it("in the car, he carries all of it: one adjustment, the credit stays, and every page agrees", async () => {
    const r = await ride("car", true);
    const credit = (await payout(r.tripId)).credit;
    const pickup = Number((await row(r.tripId)).pickup_pay_minor ?? 0);
    const a = await shown(r.tripId);
    await back(r.tripId, r.paid);
    const b = await shown(r.tripId);
    expect((await payout(r.tripId))).toMatchObject({ adjustment: -r.share, credit });
    expect([b.list, b.page], "earned on the ride: only his pickup pay is left").toEqual([pickup, pickup]);
    expect([a.weekNet - b.weekNet, a.yearNet - b.yearNet], "the week and the year fall by his share").toEqual([r.share, r.share]);
    expect([b.weekCash, b.yearCash], "the cash he took does not change").toEqual([a.weekCash, a.yearCash]);
    expect(b.dayPromotion, "the promotion still cost Movera the discount").toBe(a.dayPromotion);
    expect(a.dayMovera - b.dayMovera, "the day: the refund less what he carries").toBe(r.paid - r.share);
  });

  it("a reversal an older server wrote counts as taken", async () => {
    const r = await ride("car", true);
    await measureTotal(r, r.share, async () => {
      await sim.db.transaction().execute((trx) => reverseMoveraCredit(trx, r.tripId, "refund", sim.clock.now));
      await back(r.tripId, r.paid);
    });
  });
});
