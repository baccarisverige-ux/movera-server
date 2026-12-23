import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider } from "../support/seed.js";
import { attachTrip, checkAtBoard, countHold, releaseHold, repriceHold, sweepHolds } from "../../src/promotions/holds.js";
import { costReport, results } from "../../src/promotions/report.js";
import { erasePromotionRows } from "../../src/promotions/erase.js";
import type { AppliedDiscount } from "../../src/promotions/engine.js";
import { keepTripDiscount } from "../../src/promotions/wire.js";
import { NOW, book, endRunning, groups, promotionRow, quote, setSwitch, startedPromotion } from "./fixtures/world.js";

/** v0.18.213 draft (Rules plan/PROMOTIONS-STEPS-S2.md a1 + Fable fix 5): hold at booking, count at completion, row locks. */
let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
  await setSwitch(database.db, "SE", true);
});
afterAll(async () => {
  await database.drop();
});

const applied = (id: string, amountMinor: number, o: Partial<AppliedDiscount> = {}): AppliedDiscount => ({ source: "promotion", id, amountMinor, percentOff: 20, capMinor: 5000, paidBy: "movera", ...o });
let trips = 0;
const tripId = () => `trp_hold_${++trips}`;
const complete = (trip: string, creditedMinor: number | null = null) =>
  database.db.transaction().execute((trx) => countHold(trx, { tripId: trip, creditedMinor, now: NOW }));
const board = (trip: string, driverId: string) => database.db.transaction().execute((trx) => checkAtBoard(trx, { tripId: trip, driverId, now: NOW }));

describe("holds", () => {
  it("hold_at_booking_count_at_completion + price_lock_after_accept + results_numbers_match_ledger", async () => {
    const id = await startedPromotion(database.db, { budgetMinor: 50000 });
    const rider = await insertRider(database.db);
    const driver = await insertDriver(database.db);
    const q = await quote(database.db, groups(), rider);
    const trip = tripId();
    expect(await book(database.db, q.appliedDiscount!, rider, q.quoteId, trip)).toMatchObject({ ok: true });
    expect(await promotionRow(database.db, id)).toMatchObject({ held_minor: "4000", paid_minor: "0" });
    // The admin changes the promotion after the booking: the booked ride keeps its locked discount.
    await sql`UPDATE promotions SET percent_off = 5, cap_minor = 100 WHERE promotion_id = ${id}`.execute(database.db);
    expect(await board(trip, driver)).toEqual({ ok: true });
    const line = await complete(trip);
    expect(line).toEqual({ code: "discount", amount: { amountMinor: -4000, currency: "SEK" }, paidBy: "movera", source: { type: "promotion", id } });
    expect(await promotionRow(database.db, id)).toMatchObject({ held_minor: "0", paid_minor: "4000" });
    expect(await complete(trip)).toBeNull();
    const r = await results(database.db, id);
    expect([r.rides, r.discountPaid.amountMinor, r.budgetLeft.amountMinor, r.ridersReached]).toEqual([1, -line!.amount.amountMinor, 46000, 1]);
  });

  it("fare_change_reapplies_pct_and_cap at the re-price; completion counts what Lane B credited (board value, never more)", async () => {
    await endRunning(database.db);
    const id = await startedPromotion(database.db, { percentOff: 20, capMinor: 3000 });
    const rider = await insertRider(database.db);
    const q = await quote(database.db, groups(), rider, { fareLines: [{ code: "base", amountMinor: 10000 }] });
    expect(q.appliedDiscount).toMatchObject({ id, amountMinor: 2000 });
    const trip = tripId();
    await book(database.db, q.appliedDiscount!, rider, q.quoteId, trip);
    const repriced = await database.db.transaction().execute((trx) => repriceHold(trx, { tripId: trip, newBaseMinor: 25000, mayRise: true, now: NOW }));
    expect(repriced?.amount.amountMinor).toBe(-3000);
    expect(await promotionRow(database.db, id)).toMatchObject({ held_minor: "3000", paid_minor: "0" });
    // Lane B credited less (fare - wallet was 2500): the budget counts 2500; a higher credit would be cut to the hold.
    expect((await complete(trip, 2500))?.amount.amountMinor).toBe(-2500);
    expect(await promotionRow(database.db, id)).toMatchObject({ held_minor: "0", paid_minor: "2500" });
  });

  it("cancel_releases_hold", async () => {
    const id = await startedPromotion(database.db);
    const rider = await insertRider(database.db);
    const trip = tripId();
    await book(database.db, applied(id, 2500), rider, "qte_cancel", trip);
    expect(await database.db.transaction().execute((trx) => releaseHold(trx, { tripId: trip }, "cancelled_by_rider", NOW))).toBe(true);
    expect(await promotionRow(database.db, id)).toMatchObject({ held_minor: "0", paid_minor: "0" });
    expect(await complete(trip)).toBeNull();
  });

  it("rides_per_rider_limit", async () => {
    const id = await startedPromotion(database.db, { ridesPerRider: 2 });
    const rider = await insertRider(database.db);
    expect(await book(database.db, applied(id, 100), rider, "qte_rpr1", tripId())).toMatchObject({ ok: true });
    expect(await book(database.db, applied(id, 100), rider, "qte_rpr2", tripId())).toMatchObject({ ok: true });
    expect(await book(database.db, applied(id, 100), rider, "qte_rpr3", tripId())).toEqual({ ok: false, reason: "rides_used" });
  });

  it("auto_pause_paid_plus_held_reaches_budget (2 parallel bookings take the last places)", async () => {
    const id = await startedPromotion(database.db, { budgetMinor: 1000 });
    const [r1, r2, r3] = [await insertRider(database.db), await insertRider(database.db), await insertRider(database.db)];
    const both = await Promise.all([book(database.db, applied(id, 500), r1, "qte_ap1", tripId()), book(database.db, applied(id, 500), r2, "qte_ap2", tripId())]);
    expect(both.every((b) => b.ok)).toBe(true);
    expect(await promotionRow(database.db, id)).toMatchObject({ status: "paused", paused_reason: "budget", held_minor: "1000" });
    expect(await book(database.db, applied(id, 1), r3, "qte_ap3", tripId())).toEqual({ ok: false, reason: "budget" });
    // A cancel frees room: the promotion runs again by itself.
    await database.db.transaction().execute((trx) => releaseHold(trx, { quoteId: "qte_ap1" }, "cancelled_by_rider", NOW));
    expect(await promotionRow(database.db, id)).toMatchObject({ status: "running", paused_reason: null, held_minor: "500" });
  });

  it("parallel_bookings_cannot_both_take_last_budget", async () => {
    const id = await startedPromotion(database.db, { budgetMinor: 1500 });
    const [r0, r1, r2] = [await insertRider(database.db), await insertRider(database.db), await insertRider(database.db)];
    await book(database.db, applied(id, 1000), r0, "qte_lb0", tripId());
    const tries = await Promise.all([book(database.db, applied(id, 500), r1, "qte_lb1", tripId()), book(database.db, applied(id, 500), r2, "qte_lb2", tripId())]);
    expect(tries.filter((t) => t.ok)).toHaveLength(1);
    expect(tries.filter((t) => !t.ok)).toEqual([{ ok: false, reason: "budget" }]);
    expect(await promotionRow(database.db, id)).toMatchObject({ held_minor: "1500", status: "paused" });
  });

  it("parallel_bookings_cannot_both_take_riders_last_ride", async () => {
    const id = await startedPromotion(database.db, { ridesPerRider: 1 });
    const rider = await insertRider(database.db);
    const tries = await Promise.all([book(database.db, applied(id, 100), rider, "qte_lr1", tripId()), book(database.db, applied(id, 100), rider, "qte_lr2", tripId())]);
    expect(tries.filter((t) => t.ok)).toHaveLength(1);
    expect(tries.find((t) => !t.ok)).toEqual({ ok: false, reason: "rides_used" });
  });

  it("hold_expires_with_quote + abandoned_booking_releases_hold", async () => {
    const id = await startedPromotion(database.db);
    const rider = await insertRider(database.db);
    await book(database.db, applied(id, 700), rider, "qte_abandoned", null, new Date(NOW.getTime() + 60_000));
    await book(database.db, applied(id, 300), rider, "qte_booked", null, new Date(NOW.getTime() + 60_000));
    await database.db.transaction().execute((trx) => attachTrip(trx, "qte_booked", "trp_booked"));
    expect(await sweepHolds(database.db, NOW)).toBe(0);
    expect(await sweepHolds(database.db, new Date(NOW.getTime() + 61_000))).toBe(1);
    expect(await promotionRow(database.db, id)).toMatchObject({ held_minor: "300" });
    const states = await sql<{ quote_id: string; state: string; release_reason: string | null }>`SELECT quote_id, state, release_reason FROM promotion_holds WHERE source_id = ${id} ORDER BY quote_id`.execute(database.db);
    expect(states.rows).toEqual([{ quote_id: "qte_abandoned", state: "released", release_reason: "expired" }, { quote_id: "qte_booked", state: "held", release_reason: null }]);
  });

  it("refuse_shared_account_phone_device", async () => {
    const id = await startedPromotion(database.db);
    const rider = await insertRider(database.db, { phone: "+46701740651" });
    const samePhone = await insertDriver(database.db);
    await sql`UPDATE drivers SET phone = '+46701740651' WHERE driver_id = ${samePhone}`.execute(database.db);
    const linked = await insertDriver(database.db);
    await sql`INSERT INTO auth_provider_links (provider, provider_subject, actor, subject_id, created_at) VALUES ('apple', 'sub-1', 'rider', ${rider}, now()), ('apple', 'sub-1', 'driver', ${linked}, now())`.execute(database.db);
    const device = await insertDriver(database.db);
    const bio = (actor: string, subject: string) => sql`INSERT INTO biometric_devices (id, actor, subject_id, device_id, platform, kind, token_sha256, last_sms_at) VALUES (${`bio_${actor}_${subject}`}, ${actor}, ${subject}, 'dev-shared', 'ios', 'face', ${`h_${subject}`}, now())`.execute(database.db);
    await bio("rider", rider);
    await bio("driver", device);
    for (const [driver, reason] of [[samePhone, "shared_phone"], [linked, "shared_account"], [device, "shared_device"]] as const) {
      const trip = tripId();
      await book(database.db, applied(id, 100), rider, `qte_${trip}`, trip);
      expect(await board(trip, driver)).toEqual({ ok: false, refused: reason });
      expect(await complete(trip)).toBeNull();
    }
    const other = tripId();
    await book(database.db, applied(id, 100), rider, `qte_${other}`, other);
    expect(await board(other, await insertDriver(database.db))).toEqual({ ok: true });
    await database.db.transaction().execute((trx) => releaseHold(trx, { tripId: other }, "cancelled_by_rider", NOW));
    expect(await promotionRow(database.db, id)).toMatchObject({ held_minor: "0", paid_minor: "0" });
  });

  it("cost_report_per_promotion", async () => {
    const rows = await costReport(database.db, new Date("2026-12-01T00:00:00Z"), new Date("2027-01-01T00:00:00Z"));
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const total = await sql<{ s: string }>`SELECT sum(amount_minor) AS s FROM promotion_holds WHERE state = 'counted'`.execute(database.db);
    expect(rows.every((r) => r.sourceType === "promotion")).toBe(true);
    expect(rows.reduce((s, r) => s + r.cost.amountMinor, 0)).toBe(Number(total.rows[0]!.s));
    expect(rows.every((r) => r.count > 0 && r.currency === "SEK")).toBe(true);
  });

  it("account_delete_removes_enrolments (counted money rows kept, anonymised)", async () => {
    const id = await startedPromotion(database.db);
    const rider = await insertRider(database.db);
    const q = await quote(database.db, groups(), rider);
    const trip = tripId();
    await book(database.db, q.appliedDiscount!, rider, q.quoteId, trip);
    await complete(trip);
    await book(database.db, applied(id, 300), rider, "qte_open_at_erase", null);
    const counts = await database.db.transaction().execute((trx) => erasePromotionRows(trx, rider, NOW));
    expect(counts).toMatchObject({ promotion_holds: 1, promotion_holds_kept: 1 });
    expect(counts["promotion_enrolments"]).toBeGreaterThanOrEqual(1);
    const left = await sql<{ n: string }>`SELECT (SELECT count(*) FROM promotion_holds WHERE rider_id = ${rider}) + (SELECT count(*) FROM promotion_enrolments WHERE rider_id = ${rider}) AS n`.execute(database.db);
    expect(left.rows[0]!.n).toBe("0");
    const kept = await sql<{ amount_minor: string; rider_id: string | null }>`SELECT amount_minor, rider_id FROM promotion_holds WHERE trip_id = ${trip}`.execute(database.db);
    expect(kept.rows).toEqual([{ amount_minor: q.appliedDiscount!.amountMinor.toString(), rider_id: null }]);
    expect(await promotionRow(database.db, id)).toMatchObject({ held_minor: "0" });
  });
});

it("L-KEEP-DISCOUNT-ORDER: a ride with no discount (promotions off): its hold is asked for once, nothing of its lines is read", async () => {
  await setSwitch(database.db, "SE", false);
  try {
    const read: string[] = [];
    const line = (where: string) => ({ get code() { read.push(`${where} code`); return "base"; }, get amount() { read.push(`${where} amount`); return { amountMinor: 10000, currency: "SEK" }; } });
    const asked: string[] = [];
    const set = { fare_lines: [line("new")], commission_minor: 2500 };
    const written = set.fare_lines;
    await database.db.transaction().execute((trx) => {
      const watched = trx.withPlugin({ transformQuery: (q) => (asked.push(q.node.kind), q.node), transformResult: async (r) => r.result });
      return keepTripDiscount(watched as typeof trx, { trip_id: "trp_no_discount", boarded_at: null, fare_lines: [line("old")], commission_minor: 2000 }, set, NOW);
    });
    expect(read, "read of the lines").toEqual([]);
    expect(asked, "database reads").toHaveLength(1);
    expect(set.fare_lines, "written as asked").toBe(written);
  } finally {
    await setSwitch(database.db, "SE", true);
  }
});
