import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Principal } from "../../src/auth/guard.js";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { driverPaidMovera } from "../../src/admin/driversOwing.js";
import { listPayouts, makePayouts } from "../../src/admin/payouts.js";
import { seedDriver } from "../../src/drivers/service.js";
import { newId } from "../../src/ids.js";
import { handleCardEvent } from "../../src/payments/cardEvents.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertRider, insertTrip } from "../support/seed.js";
import { call, signIn, testWorld } from "../support/world.js";

// Set-up: the bank of every driver here is approved.
vi.mock("../../src/drivers/bankApproved.js", () => import("../support/bankApproved.js"));

/**
 * v0.18.225 DRIVER-WALLET-PAYOUT-DETAILS (owner 2026-12-14; contract.json#driverPayoutDetails; driver PR
 * Movera-driver-app#761, admin PR Admin-panel-movera-dispatch#454): Payout.breakdown / Payout.adjustments /
 * payoutDueLocal, GET /driver/payouts/week, POST /admin/drivers/{driverId}/payout-adjustments (finance.edit, idempotent,
 * audited, into the next payout). A lost card dispute shows as "Tvist" with its trip, each part once: its payout line in
 * the payout that holds the entry, its held part in the payout whose transfer held it — never again from
 * card_transfer_items.forfeited_minor, never also in rides; only the driver's share of the disputed amount is taken.
 */

let database: TestDatabase;
let app: FastifyInstance;
const WEEK1 = { from: new Date("2026-11-02T00:00:00Z"), to: new Date("2026-11-09T00:00:00Z") };
const WEEK2 = { from: new Date("2026-11-09T00:00:00Z"), to: new Date("2026-11-16T00:00:00Z") };
const clock = { now: new Date("2026-11-04T10:00:00Z") };
/** When the two disputed card rides of week 1 ended (their tripDate). */
const RIDES_END = new Date("2026-11-04T08:30:00Z");
const SUPER = { actor: "admin", subjectId: "adm_pd", sessionId: "s_pd", zones: ["*"], role: "super", perms: [] } as unknown as Principal;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
let driverId: string;
let otherDriverId: string;
let driverHeaders: Record<string, string>;
let admin: { headers: Record<string, string>; adminId: string };
let riderId: string;
let n = 0;

const entry = (driver: string, kind: "trip" | "tip" | "adjustment", amount: number, at: Date, extra: { tripId?: string | null; cash?: number } = {}) =>
  database.db.insertInto("earnings_entries").values({ entry_id: newId("ern", at.getTime() + ++n), driver_id: driver, trip_id: extra.tripId ?? null, kind, currency: "SEK", amount_minor: amount, gross_minor: null, commission_minor: null, cash_minor: extra.cash ?? null, at }).execute();
const pay = async (driver: string, week: { from: Date; to: Date }) =>
  (await database.db.transaction().execute((trx) => makePayouts(trx, { driverId: driver, from: week.from, to: week.to, source: "weekly", by: null }, week.to)))[0]!;
const adminItem = async (driver: string, payoutId: string) => (await listPayouts(database.db, SUPER, { limit: 50, driverId: driver })).items.find((p) => p.payoutId === payoutId)! as Record<string, unknown> & { breakdown: Record<string, unknown>; adjustments: Record<string, unknown>[] };
const adjust = (driver: string, body: unknown, key?: string, headers = admin.headers) => call(app, "POST", `/admin/drivers/${driver}/payout-adjustments`, headers, body, key);

async function cardTrip(driver: string, t: { fare: number; earnings: number; intent: string; endedAt: Date }) {
  const tripId = await insertTrip(database.db, riderId, { status: "completed", driverId: driver });
  await database.db.updateTable("trips").set({ ended_at: t.endedAt, payment_method: "card", payment_status: "captured", fare_minor: t.fare, driver_earnings_minor: t.earnings, payment_intent_id: t.intent, card_state: "captured", card_captured_minor: t.fare, currency: "SEK" }).where("trip_id", "=", tripId).execute();
  return tripId;
}
const loseDispute = (id: string, intent: string, amount: number) =>
  database.db.transaction().execute((trx) => handleCardEvent(trx, { type: "charge.dispute.closed", data: { object: { id, amount, currency: "sek", reason: "fraudulent", payment_intent: intent, status: "lost" } } } as never, clock.now));

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  riderId = await insertRider(database.db);
  for (const [i, phone] of [TEST_PHONES[1]!, TEST_PHONES[2]!].entries()) {
    const made = await database.db.transaction().execute((trx) => seedDriver(trx, { phone, firstName: `Pay ${i}`, make: "Volvo", model: "V60", year: 2021, color: "Black", plate: `PDT00${i}`, categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now));
    if (i === 0) driverId = made.driverId;
    else otherDriverId = made.driverId;
  }
  await database.db.updateTable("drivers").set({ country: "SE" }).execute();
  driverHeaders = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
  admin = await adminSession(app, database.db, "finance", { now: clock.now });
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("POST /admin/drivers/{driverId}/payout-adjustments (finance.edit, idempotent, audited)", () => {
  it("saves once per Idempotency-Key (a replay answers the same and writes nothing) and audits it", async () => {
    const body = { type: "bonus", amount: sek(5000), reason: "  Helgbonus  " };
    const first = await adjust(driverId, body, "pd-adjust-key-0000001");
    expect(first.statusCode).toBe(201);
    const view = first.json();
    expect(view).toMatchObject({ type: "bonus", label: "Helgbonus", amount: sek(5000), createdAt: clock.now.toISOString(), payoutId: null });
    expect(view.adjustmentId).toMatch(/^adj_/);
    expect(view.tripId).toBeUndefined();
    const again = await adjust(driverId, body, "pd-adjust-key-0000001");
    expect([again.statusCode, again.json()]).toEqual([201, view]);
    const rows = await database.db.selectFrom("payout_adjustments").selectAll().where("driver_id", "=", driverId).execute();
    expect(rows).toHaveLength(1);
    const e = await database.db.selectFrom("earnings_entries").selectAll().where("entry_id", "=", rows[0]!.entry_id).executeTakeFirstOrThrow();
    // Never a ride's pay change: kind adjustment with NO trip, unpaid (his next payout takes it).
    expect([e.kind, e.trip_id, Number(e.amount_minor), e.payout_id]).toEqual(["adjustment", null, 5000, null]);
    const audits = await database.db.selectFrom("admin_audit").selectAll().where("action", "=", "driver.payout_adjustment").execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ target_id: driverId });
    expect(audits[0]!.detail).toMatchObject({ adjustmentId: view.adjustmentId, type: "bonus", amount: sek(5000), reason: "Helgbonus", tripId: null });
  });

  it("takes money with a trip of his (tripDate = the trip's end)", async () => {
    const endedAt = new Date("2026-11-03T18:00:00Z");
    const tripId = await insertTrip(database.db, riderId, { status: "completed", driverId });
    await database.db.updateTable("trips").set({ ended_at: endedAt }).where("trip_id", "=", tripId).execute();
    clock.now = new Date("2026-11-04T10:05:00Z");
    const res = await adjust(driverId, { type: "correction", amount: sek(-3000), reason: "Fel tull", tripId });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ type: "correction", amount: sek(-3000), tripId, tripDate: endedAt.toISOString() });
  });

  it("refuses with the contract's reasons and writes nothing", async () => {
    const before = await database.db.selectFrom("payout_adjustments").select("adjustment_id").execute();
    const reason = async (body: unknown, driver = driverId) => {
      const res = await adjust(driver, body);
      return [res.statusCode, res.json().reason];
    };
    const ok = { type: "bonus", amount: sek(100), reason: "Bra jobbat" };
    expect(await reason({ ...ok, reason: " a " })).toEqual([400, "reason_required"]);
    expect(await reason({ ...ok, reason: "x".repeat(301) })).toEqual([400, "reason_required"]);
    expect(await reason({ ...ok, amount: sek(0) })).toEqual([400, "invalid_amount"]);
    expect(await reason({ ...ok, amount: sek(12.5) })).toEqual([400, "invalid_amount"]);
    expect(await reason({ ...ok, amount: sek(100_000_001) })).toEqual([400, "invalid_amount"]);
    expect(await reason({ ...ok, amount: { amountMinor: 100, currency: "USD" } })).toEqual([400, "unknown_currency"]);
    // Fable final review (SHOULD): a known currency that is not the driver's own (SE: SEK) is refused too.
    expect(await reason({ ...ok, amount: { amountMinor: 100, currency: "TND" } })).toEqual([400, "currency_mismatch"]);
    const othersTrip = await insertTrip(database.db, riderId, { status: "completed", driverId: otherDriverId });
    expect(await reason({ ...ok, tripId: othersTrip })).toEqual([400, "trip_not_found"]);
    expect(await reason(ok, "drv_nobody")).toEqual([404, "driver_not_found"]);
    const noFinance = await adminSession(app, database.db, "dispatcher", { now: clock.now });
    expect((await adjust(driverId, ok, undefined, noFinance.headers)).statusCode).toBe(403);
    const noKey = await app.inject({ method: "POST", url: `/api/v1/admin/drivers/${driverId}/payout-adjustments`, headers: { ...admin.headers, "content-type": "application/json" }, payload: ok });
    expect(noKey.statusCode).toBe(400);
    expect(await database.db.selectFrom("payout_adjustments").select("adjustment_id").execute()).toEqual(before);
  });
});

describe("Fable re-review: the waiting adjustments from the server, no double entry, currency from the zone", () => {
  let third: string;
  const pending = (driver: string, headers = admin.headers) => call(app, "GET", `/admin/drivers/${driver}/payout-adjustments`, headers);
  it("GET lists the adjustments not yet in a payout (newest first); a reload / another admin sees them", async () => {
    const made = await database.db.transaction().execute((trx) => seedDriver(trx, { phone: TEST_PHONES[5]!, firstName: "Pay 3", make: "Volvo", model: "V60", year: 2021, color: "Black", plate: "PDT003", categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now));
    third = made.driverId;
    await database.db.updateTable("drivers").set({ country: "SE" }).where("driver_id", "=", third).execute();
    expect((await pending(third)).json()).toEqual({ items: [] });
    const a = (await adjust(third, { type: "bonus", amount: sek(2000), reason: "Helg" }, "pd-pending-key-000001")).json();
    clock.now = new Date(clock.now.getTime() + 1000);
    const b = (await adjust(third, { type: "correction", amount: sek(-500), reason: "Fel" }, "pd-pending-key-000002")).json();
    const other = await adminSession(app, database.db, "finance", { now: clock.now });
    const listed = (await pending(third, other.headers)).json();
    expect(listed).toEqual({ items: [b, a] });
    const noFinance = await adminSession(app, database.db, "dispatcher", { now: clock.now });
    expect((await pending(third, noFinance.headers)).statusCode).toBe(403);
    expect((await pending("drv_nobody")).statusCode).toBe(404);
  });
  it("the same waiting adjustment again (new Idempotency-Key) is 409 duplicate_adjustment and writes nothing", async () => {
    const before = await database.db.selectFrom("payout_adjustments").select("adjustment_id").where("driver_id", "=", third).execute();
    const twin = await adjust(third, { type: "bonus", amount: sek(2000), reason: "Helg" }, "pd-pending-key-000003");
    expect([twin.statusCode, twin.json().reason]).toEqual([409, "duplicate_adjustment"]);
    expect(await database.db.selectFrom("payout_adjustments").select("adjustment_id").where("driver_id", "=", third).execute()).toEqual(before);
    // Another amount is not a twin.
    expect((await adjust(third, { type: "bonus", amount: sek(2100), reason: "Helg" }, "pd-pending-key-000004")).statusCode).toBe(201);
  });
  it("a driver with no country: the currency is checked against his zone's country", async () => {
    await database.db.updateTable("drivers").set({ country: null }).where("driver_id", "=", third).execute();
    const res = await adjust(third, { type: "bonus", amount: { amountMinor: 100, currency: "TND" }, reason: "Fel valuta" }, "pd-pending-key-000005");
    expect([res.statusCode, res.json().reason]).toEqual([400, "currency_mismatch"]);
    await database.db.updateTable("drivers").set({ country: "SE" }).where("driver_id", "=", third).execute();
  });
});

describe("Payout.breakdown / adjustments: the week's lines, each amount once", () => {
  let week1: string;
  let week2: string;
  let heldTrip: string;
  let lineTrip: string;

  it("week 1: rides, tips, Other (admin items) and cash add up to Payout.amount; the admin sees payoutId", async () => {
    await entry(driverId, "trip", 51500, clock.now, { cash: 35600 });
    await entry(driverId, "tip", 5000, clock.now);
    // Two card rides of week 1 whose disputes come later.
    heldTrip = await cardTrip(driverId, { fare: 4000, earnings: 3000, intent: "pi_pd_held", endedAt: RIDES_END });
    lineTrip = await cardTrip(driverId, { fare: 20000, earnings: 15000, intent: "pi_pd_line", endedAt: RIDES_END });
    await entry(driverId, "trip", 3000, clock.now, { tripId: heldTrip });
    await entry(driverId, "trip", 15000, clock.now, { tripId: lineTrip });
    const p = await pay(driverId, WEEK1);
    week1 = p.payout_id;
    // 51500 + 3000 + 15000 rides, 5000 tips, +5000 bonus −3000 correction, −35600 cash.
    expect(Number(p.amount_minor)).toBe(40900);
    const item = await adminItem(driverId, week1);
    expect(item.breakdown).toEqual({ rides: sek(69500), tips: sek(5000), ridesAndTips: sek(74500), other: sek(2000), cashReceived: sek(35600), moveraGets: expect.objectContaining({ currency: "SEK" }) });
    expect(item.breakdown["moveraGets"]).toEqual((item["summary"] as { moveraGets: unknown }).moveraGets);
    expect(item.adjustments.map((a) => [a["type"], a["label"], a["amount"], a["payoutId"]])).toEqual([
      ["bonus", "Helgbonus", sek(5000), week1],
      ["correction", "Fel tull", sek(-3000), week1],
    ]);
    expect(item.breakdown["debt"]).toBeUndefined();
  });

  it("GET /driver/payouts/week: his view of one week (no payoutId on the items, payoutDueLocal while unpaid); 404 / 400", async () => {
    const res = await call(app, "GET", `/driver/payouts/week?periodStart=${encodeURIComponent(WEEK1.from.toISOString())}`, driverHeaders);
    expect(res.statusCode).toBe(200);
    const w = res.json();
    expect([w.payoutId, w.status, w.amount, w.breakdown.other, w.breakdown.ridesAndTips]).toEqual([week1, "pending", sek(40900), sek(2000), sek(74500)]);
    expect(w.adjustments.every((a: Record<string, unknown>) => !("payoutId" in a))).toBe(true);
    expect(w.payoutDueLocal).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(w.lines).toBeUndefined();
    // The same week through the list (one view).
    const list = (await call(app, "GET", "/driver/payouts?limit=10", driverHeaders)).json();
    expect(list.items.find((p: { payoutId: string }) => p.payoutId === week1)).toEqual(w);
    expect(w.payoutDueLocal).toBe(list.nextPayoutLocal);
    const none = await call(app, "GET", `/driver/payouts/week?periodStart=${encodeURIComponent("2026-10-26T00:00:00Z")}`, driverHeaders);
    expect([none.statusCode, none.json().reason]).toEqual([404, "payout_not_found"]);
    expect((await call(app, "GET", "/driver/payouts/week?periodStart=last-week", driverHeaders)).statusCode).toBe(400);
    expect((await call(app, "GET", "/driver/payouts/week", driverHeaders)).statusCode).toBe(400);
    // Another driver never reads it.
    const other = (await signIn(app, TEST_PHONES[2]!, "driver")).headers;
    expect((await call(app, "GET", `/driver/payouts/week?periodStart=${encodeURIComponent(WEEK1.from.toISOString())}`, other)).statusCode).toBe(404);
  });

  it("lost disputes: only his share; the held part shows on the payout that held it, the line part on the next payout, never twice", async () => {
    // The transfer of week 1 held both disputed rides (as connect.ts transferDriver writes them); the line trip only 2000 of 15000.
    await database.db.insertInto("card_transfer_items").values([
      { payout_id: week1, trip_id: heldTrip, driver_id: driverId, currency: "SEK", amount_minor: 3000, held: true, hold_reason: "dispute", created_at: WEEK1.to },
      { payout_id: week1, trip_id: lineTrip, driver_id: driverId, currency: "SEK", amount_minor: 2000, held: true, hold_reason: "dispute", created_at: WEEK1.to },
    ]).execute();
    clock.now = new Date("2026-11-11T09:00:00Z");
    // 4000 of a 4000 ride disputed: his share 3000, all kept from the held 3000.
    await loseDispute("dp_pd_held", "pi_pd_held", 4000);
    // 4000 of a 20000 ride disputed: his share 4000 × 15000 / 20000 = 3000 (never the whole ride): 2000 kept from the held
    // part, 1000 a line on his next payout.
    await loseDispute("dp_pd_line", "pi_pd_line", 4000);
    await loseDispute("dp_pd_line", "pi_pd_line", 4000); // a repeated event takes nothing more
    const rows = await database.db.selectFrom("card_dispute_adjustments").selectAll().orderBy("dispute_id").execute();
    expect(rows.map((r) => [r.dispute_id, Number(r.held_kept_minor), Number(r.payout_line_minor), r.held_payout_id, r.entry_id !== null])).toEqual([
      ["dp_pd_held", 3000, 0, week1, false],
      ["dp_pd_line", 2000, 1000, week1, true],
    ]);
    const items = await database.db.selectFrom("card_transfer_items").select(["trip_id", "forfeited_minor"]).where("payout_id", "=", week1).execute();
    expect(Object.fromEntries(items.map((i) => [i.trip_id, Number(i.forfeited_minor)]))).toEqual({ [heldTrip]: 3000, [lineTrip]: 2000 });

    // Week 1 (already made): the held parts are listed there with card_dispute_adjustments' amounts — once, not again from
    // forfeited_minor (that would be −10000), and the trips' own pay stays in rides.
    const w1 = await adminItem(driverId, week1);
    const disputes = w1.adjustments.filter((a) => a["type"] === "dispute");
    expect(disputes.map((a) => [a["adjustmentId"], a["label"], a["tripId"], a["tripDate"], a["amount"]])).toEqual([
      ["dsp_dp_pd_held_held", "Kortbetalning bestriden", heldTrip, RIDES_END.toISOString(), sek(-3000)],
      ["dsp_dp_pd_line_held", "Kortbetalning bestriden", lineTrip, RIDES_END.toISOString(), sek(-2000)],
    ]);
    expect(w1.breakdown["other"]).toEqual(sek(5000 - 3000 - 3000 - 2000));
    expect(w1.breakdown["rides"]).toEqual(sek(69500));

    // Week 2: the 1000 line, listed once as Other and NOT in rides.
    await entry(driverId, "trip", 10000, clock.now);
    const p2 = await pay(driverId, WEEK2);
    week2 = p2.payout_id;
    expect(Number(p2.amount_minor)).toBe(10000 - 1000);
    const w2 = await adminItem(driverId, week2);
    expect(w2.adjustments.map((a) => [a["adjustmentId"], a["tripId"], a["amount"]])).toEqual([["dsp_dp_pd_line", lineTrip, sek(-1000)]]);
    expect(w2.breakdown).toMatchObject({ rides: sek(10000), tips: sek(0), ridesAndTips: sek(10000), other: sek(-1000), cashReceived: sek(0) });
    // The sum rule: amount = ridesAndTips + other − cash.
    expect(10000 - 1000 - 0).toBe(Number(p2.amount_minor));
    // A week later on the test clock: the app refreshes its session first.
    driverHeaders = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
    const mine = (await call(app, "GET", `/driver/payouts/week?periodStart=${encodeURIComponent(WEEK2.from.toISOString())}`, driverHeaders)).json();
    expect(mine.adjustments).toEqual([{ adjustmentId: "dsp_dp_pd_line", type: "dispute", label: "Kortbetalning bestriden", tripId: lineTrip, tripDate: RIDES_END.toISOString(), amount: sek(-1000), createdAt: clock.now.toISOString() }]);
  });
});

describe("two lost disputes on one held ride (v0.18.223 N2: forfeited_minor is added, never overwritten)", () => {
  it("each dispute's held part is listed once with its own amount; together they are the item's forfeited_minor, never counted again", async () => {
    const saved = clock.now;
    clock.now = new Date("2026-11-04T10:00:00Z");
    const tripId = await cardTrip(otherDriverId, { fare: 10000, earnings: 8000, intent: "pi_pd_two", endedAt: RIDES_END });
    await entry(otherDriverId, "trip", 8000, clock.now, { tripId });
    const p = await pay(otherDriverId, WEEK1);
    await database.db.insertInto("card_transfer_items").values({ payout_id: p.payout_id, trip_id: tripId, driver_id: otherDriverId, currency: "SEK", amount_minor: 8000, held: true, hold_reason: "dispute", created_at: WEEK1.to }).execute();
    clock.now = new Date("2026-11-11T09:00:00Z");
    // 2000 of 10000 disputed: his share 1600; then another dispute of 3000: his share 2400. Both kept from the held 8000.
    await loseDispute("dp_two_a", "pi_pd_two", 2000);
    await loseDispute("dp_two_b", "pi_pd_two", 3000);
    await loseDispute("dp_two_a", "pi_pd_two", 2000); // N1: a repeated close takes nothing more
    const item = await database.db.selectFrom("card_transfer_items").select(["forfeited_minor", "outcome"]).where("payout_id", "=", p.payout_id).executeTakeFirstOrThrow();
    expect([Number(item.forfeited_minor), item.outcome]).toEqual([4000, null]);
    const rows = await database.db.selectFrom("card_dispute_adjustments").select(["dispute_id", "held_kept_minor", "payout_line_minor", "held_payout_id"]).where("trip_id", "=", tripId).orderBy("dispute_id").execute();
    expect(rows.map((r) => [r.dispute_id, Number(r.held_kept_minor), Number(r.payout_line_minor), r.held_payout_id])).toEqual([
      ["dp_two_a", 1600, 0, p.payout_id],
      ["dp_two_b", 2400, 0, p.payout_id],
    ]);
    const w = await adminItem(otherDriverId, p.payout_id);
    const disputes = w.adjustments.filter((a) => a["type"] === "dispute");
    expect(disputes.map((a) => [a["adjustmentId"], a["amount"]])).toEqual([
      ["dsp_dp_two_a_held", sek(-1600)],
      ["dsp_dp_two_b_held", sek(-2400)],
    ]);
    // Listed once: −4000 in all (= forfeited_minor), not −1600 − 2400 − 4000 again from forfeited_minor.
    expect(w.breakdown["other"]).toEqual(sek(-4000));
    expect(w.breakdown["rides"]).toEqual(sek(8000));
    clock.now = saved;
  });
});

describe("breakdown.debt: carried, fromLastWeek, settled", () => {
  it("a week below 0 carries his debt; paid later by 'Driver paid Movera' it is settled", async () => {
    const d = (await database.db.transaction().execute((trx) => seedDriver(trx, { phone: TEST_PHONES[3]!, firstName: "Debt", make: "Volvo", model: "V60", year: 2021, color: "Black", plate: "PDT009", categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now))).driverId;
    await entry(d, "trip", 98000, new Date("2026-11-04T10:00:00Z"), { cash: 110000 });
    const p = await pay(d, WEEK1);
    expect(Number(p.amount_minor)).toBe(-12000);
    expect((await adminItem(d, p.payout_id)).breakdown).toMatchObject({ rides: sek(98000), cashReceived: sek(110000), debt: { amount: sek(-12000), state: "carried" } });
    await database.db.transaction().execute((trx) => driverPaidMovera(trx, SUPER, d, { expectedOwed: sek(12000), amount: sek(5000), reason: "Swish" }, clock.now));
    expect((await adminItem(d, p.payout_id)).breakdown["debt"]).toEqual({ amount: sek(-7000), state: "carried" });
    await database.db.transaction().execute((trx) => driverPaidMovera(trx, SUPER, d, { expectedOwed: sek(7000), amount: sek(7000), reason: "Swish" }, clock.now));
    const paid = await adminItem(d, p.payout_id);
    expect([paid["status"], paid.breakdown["debt"]]).toEqual(["paid", { amount: sek(12000), state: "settled" }]);
  });

  it("fromLastWeek: what the card transfer nets (paid) or will net now (pending, active account) for older weeks below 0", async () => {
    const d = (await database.db.transaction().execute((trx) => seedDriver(trx, { phone: TEST_PHONES[4]!, firstName: "Net", make: "Volvo", model: "V60", year: 2021, color: "Black", plate: "PDT010", categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now))).driverId;
    await entry(d, "trip", 1000, new Date("2026-11-04T10:00:00Z"), { cash: 13000 });
    const old = await pay(d, WEEK1);
    expect(Number(old.amount_minor)).toBe(-12000);
    await entry(d, "trip", 50000, new Date("2026-11-11T10:00:00Z"));
    const next = await pay(d, WEEK2);
    // v0.18.343 round 2 (debtModel.driverOwesNetting.markPaid, owner 2026-12-29 "Yes, add them"): without an active payout
    // account Mark as paid by hand nets the older week too, so it shows the same.
    expect((await adminItem(d, next.payout_id)).breakdown["debt"]).toEqual({ amount: sek(-12000), state: "fromLastWeek" });
    await database.db.insertInto("driver_payout_accounts").values({ driver_id: d, account_id: `acct_${d}`, status: "active", created_at: clock.now, updated_at: clock.now }).execute();
    expect((await adminItem(d, next.payout_id)).breakdown["debt"]).toEqual({ amount: sek(-12000), state: "fromLastWeek" });
    // Paid by the transfer: the plan's netted owes.
    await database.db.insertInto("card_ops").values({ op_key: `card_payout:${next.payout_id}`, kind: "transfer", ref_id: next.payout_id, status: "done", stripe_id: "tr_pd", result: null, payload: JSON.stringify({ payoutId: next.payout_id, netted: 12000 }), created_at: clock.now, done_at: clock.now }).execute();
    await database.db.updateTable("payouts").set({ status: "paid", paid_at: clock.now, paid_by: "stripe_connect" }).where("payout_id", "=", next.payout_id).execute();
    const paid = await adminItem(d, next.payout_id);
    expect([paid["paidAt"], paid.breakdown["debt"]]).toEqual([clock.now.toISOString(), { amount: sek(-12000), state: "fromLastWeek" }]);
    const mine = (await call(app, "GET", "/driver/payouts?limit=10", (await signIn(app, TEST_PHONES[4]!, "driver")).headers)).json();
    const item = mine.items.find((p: { payoutId: string }) => p.payoutId === next.payout_id);
    expect(item.payoutDueLocal).toBeUndefined();
    expect(item.paidAt).toBe(clock.now.toISOString());
  });
});

describe("Fable round 4: breakdown.held (held out of the card transfer, sent later) and the payout_sent notice", () => {
  it("held while part of the paid payout is held; sent once it is released; the notice names the held part", async () => {
    const d = (await database.db.transaction().execute((trx) => seedDriver(trx, { phone: TEST_PHONES[0]!, firstName: "Held", make: "Volvo", model: "V60", year: 2021, color: "Black", plate: "PDT011", categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now))).driverId;
    await database.db.updateTable("drivers").set({ country: "SE" }).where("driver_id", "=", d).execute();
    const tripId = await insertTrip(database.db, riderId, { status: "completed", driverId: d });
    await entry(d, "trip", 50000, new Date("2026-11-04T10:00:00Z"), { tripId });
    const p = await pay(d, WEEK1);
    await database.db.updateTable("payouts").set({ status: "paid", paid_at: clock.now }).where("payout_id", "=", p.payout_id).execute();
    await database.db.insertInto("card_transfer_items").values({ payout_id: p.payout_id, trip_id: tripId, driver_id: d, currency: "SEK", amount_minor: 30000, held: true, hold_reason: "unsettled", created_at: clock.now }).execute();
    expect((await adminItem(d, p.payout_id)).breakdown["held"]).toEqual({ amount: sek(30000), state: "held" });
    await database.db.updateTable("card_transfer_items").set({ outcome: "released", released_at: clock.now }).where("payout_id", "=", p.payout_id).execute();
    expect((await adminItem(d, p.payout_id)).breakdown["held"]).toEqual({ amount: sek(30000), state: "sent" });
    const { payoutSentNotice } = await import("../../src/admin/payouts.js");
    await database.db.transaction().execute((trx) => payoutSentNotice(trx, { payout_id: p.payout_id, driver_id: d, amount_minor: 20000, currency: "SEK", held_minor: 30000 }, clock.now));
    const n = await database.db.selectFrom("notifications").selectAll().where("subject_id", "=", d).where("kind", "=", "payout_sent").executeTakeFirstOrThrow();
    expect(n.body).toMatch(/200,00 kr.*300,00 kr/);
    expect((n.data as { held?: unknown }).held).toEqual(sek(30000));
  });
});
