import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertRider } from "../support/seed.js";
import { createVoucher } from "../../src/promotions/vouchers.js";
import { mine } from "../../src/promotions/report.js";
import { recount } from "../../src/promotions/enrol.js";
import { NOW, SUPER, groups, quote, setSwitch, startedPromotion } from "./fixtures/world.js";

/** v0.18.213 draft (Rules plan/PROMOTIONS-STEPS-S2.md a1): the quote hook, per-country switch, vouchers and enrolment. */
let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.drop();
});

const voucher = (code: string, o: Record<string, unknown> = {}) =>
  database.db.transaction().execute((trx) => createVoucher(trx, SUPER, {
    code, country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", percentOff: 5, capMinor: 3000, maxUsesTotal: 100, maxUsesPerRider: 2,
    budgetMinor: 50000, startsLocal: "2026-12-01T00:00", endsLocal: "2026-12-31T00:00", ...o,
  }, NOW));

describe("promotions at quote time", () => {
  it("switch_off_quote_unchanged: the setting OFF (default, no document) gives nothing, enrols nobody", async () => {
    const id = await startedPromotion(database.db, { country: "DK", currency: "DKK", timeZone: "Europe/Copenhagen" });
    const rider = await insertRider(database.db);
    const q = await quote(database.db, groups(), rider, { country: "DK", currency: "DKK", voucherCode: "ANY-CODE" });
    expect(q.appliedDiscount).toBeNull();
    expect(q.betterOfferHint).toBe(false);
    expect(q).not.toHaveProperty("voucherStatus");
    const enrolled = await sql<{ n: string }>`SELECT count(*) AS n FROM promotion_enrolments WHERE promotion_id = ${id}`.execute(database.db);
    expect(enrolled.rows[0]!.n).toBe("0");
  });

  it("se_off_fr_on: one setting per country document", async () => {
    await setSwitch(database.db, "SE", false);
    await setSwitch(database.db, "FR", true);
    await startedPromotion(database.db, { country: "SE" });
    await startedPromotion(database.db, { country: "FR", currency: "EUR", timeZone: "Europe/Paris" });
    const rider = await insertRider(database.db);
    expect((await quote(database.db, groups(), rider)).appliedDiscount).toBeNull();
    const fr = await quote(database.db, groups(), rider, { country: "FR", currency: "EUR", zoneId: "paris" });
    expect(fr.appliedDiscount?.amountMinor).toBe(4000);
    expect(fr.appliedDiscount?.paidBy).toBe("movera");
    await setSwitch(database.db, "SE", true);
  });

  it("voucher_redeem_wins + voucher_typed_after_price_requotes + voucher_removed_requotes_best_promo", async () => {
    const rider = await insertRider(database.db);
    await voucher("SMALL-5");
    const before = await quote(database.db, groups(), rider);
    const typed = await quote(database.db, groups(), rider, { voucherCode: "small-5" });
    const removed = await quote(database.db, groups(), rider, { voucherCode: null });
    expect(before.appliedDiscount?.source).toBe("promotion");
    expect([typed.appliedDiscount?.source, typed.appliedDiscount?.amountMinor, typed.betterOfferHint, typed.voucherStatus]).toEqual(["voucher", 1000, true, "applied"]);
    expect(typed.quoteId).not.toBe(before.quoteId);
    expect(removed.appliedDiscount?.source).toBe("promotion");
    const redeemed = await sql<{ quote_id: string; amount_minor: string }>`SELECT quote_id, amount_minor FROM voucher_redemptions WHERE rider_id = ${rider}`.execute(database.db);
    expect(redeemed.rows).toEqual([{ quote_id: typed.quoteId, amount_minor: "1000" }]);
  });

  it("voucher_expired_refused (and unknown): the best promotion applies, the status says why", async () => {
    await voucher("OLD-CODE", { startsLocal: "2026-11-01T00:00", endsLocal: "2026-12-01T00:00" });
    const rider = await insertRider(database.db);
    const old = await quote(database.db, groups(), rider, { voucherCode: "OLD-CODE" });
    expect([old.voucherStatus, old.appliedDiscount?.source]).toEqual(["expired", "promotion"]);
    expect((await quote(database.db, groups(), rider, { voucherCode: "NOPE-1234" })).voucherStatus).toBe("unknown");
  });

  it("start_end_zone_local_time + scheduled_ride_across_midnight_end_date", async () => {
    await setSwitch(database.db, "PT", true);
    // Lisbon is UTC+0 in winter, Stockholm UTC+1: the same local end means a different instant.
    const id = await startedPromotion(database.db, { country: "PT", currency: "EUR", timeZone: "Europe/Lisbon", startsLocal: "2026-12-01T00:00", endsLocal: "2026-12-20T00:00" });
    const row = (await sql<{ starts_at: Date; ends_at: Date }>`SELECT starts_at, ends_at FROM promotions WHERE promotion_id = ${id}`.execute(database.db)).rows[0]!;
    expect(row.ends_at.toISOString()).toBe("2026-12-20T00:00:00.000Z");
    const se = await startedPromotion(database.db, { country: "NO", currency: "NOK", timeZone: "Europe/Oslo", endsLocal: "2026-12-20T00:00" });
    const seRow = (await sql<{ ends_at: Date }>`SELECT ends_at FROM promotions WHERE promotion_id = ${se}`.execute(database.db)).rows[0]!;
    expect(seRow.ends_at.toISOString()).toBe("2026-12-19T23:00:00.000Z");
    const rider = await insertRider(database.db);
    const pt = { country: "PT", currency: "EUR", zoneId: "lisboa" } as const;
    // Booked on the 15th for 23:50 on the 19th (still inside) and for 00:10 on the 20th (after the end): judged at pickup.
    expect((await quote(database.db, groups(), rider, { ...pt, pickupAt: new Date("2026-12-19T23:50:00Z") })).appliedDiscount?.id).toBe(id);
    expect((await quote(database.db, groups(), rider, { ...pt, pickupAt: new Date("2026-12-20T00:10:00Z") })).appliedDiscount).toBeNull();
    // scheduled_promo_must_run_at_pickup: booked before the start for a pickup after it.
    const later = await startedPromotion(database.db, { country: "PT", currency: "EUR", timeZone: "Europe/Lisbon", startsLocal: "2026-12-22T00:00", endsLocal: "2026-12-23T00:00", percentOff: 50 });
    expect((await quote(database.db, groups(), rider, { ...pt, pickupAt: new Date("2026-12-22T08:00:00Z") })).appliedDiscount?.id).toBe(later);
    expect((await quote(database.db, groups(), rider, { ...pt })).appliedDiscount?.id).toBe(id);
  });
});

describe("enrolment", () => {
  it("enrol_stays_after_leaving_group + only_enrolled_get_cards", async () => {
    await setSwitch(database.db, "FI", true);
    const g = groups();
    const id = await startedPromotion(database.db, { country: "FI", currency: "EUR", timeZone: "Europe/Helsinki", audience: "group", groupId: "grp_loyal", showOnHome: true, designs: [{ mediaId: "med_home_1", descriptions: { sv: "a", en: "b", fr: "c" } }, { mediaId: "med_off", enabled: false }] });
    const member = await insertRider(database.db);
    const outsider = await insertRider(database.db);
    g.join(member, "grp_loyal", new Date("2026-11-01T00:00:00Z"));
    const fi = { country: "FI", currency: "EUR", zoneId: "hki" } as const;
    expect((await quote(database.db, g, outsider, fi)).appliedDiscount).toBeNull();
    expect((await quote(database.db, g, member, fi)).appliedDiscount?.id).toBe(id);
    g.leave(member, "grp_loyal", new Date("2026-12-15T00:00:00Z"));
    expect((await quote(database.db, g, member, fi)).appliedDiscount?.id).toBe(id);
    const cards = await mine(database.db, member, NOW);
    expect(cards.promotions.map((p) => p.promotionId)).toContain(id);
    expect(cards.home).toEqual({ promotionId: id, designs: [expect.objectContaining({ mediaId: "med_home_1" })] });
    expect(await mine(database.db, outsider, NOW)).toEqual({ promotions: [], home: null });
  });

  it("group_full_wait_order: max riders full -> waiting, entering in member-since order", async () => {
    await setSwitch(database.db, "EE", true);
    const g = groups();
    const id = await startedPromotion(database.db, { country: "EE", currency: "EUR", timeZone: "Europe/Tallinn", audience: "group", groupId: "grp_new", maxRiders: 1 });
    const [a, b, c] = [await insertRider(database.db), await insertRider(database.db), await insertRider(database.db)];
    g.join(a, "grp_new", new Date("2026-11-05T00:00:00Z")).join(b, "grp_new", new Date("2026-11-03T00:00:00Z")).join(c, "grp_new", new Date("2026-11-01T00:00:00Z"));
    const ee = { country: "EE", currency: "EUR", zoneId: "tln" } as const;
    expect((await quote(database.db, g, a, ee)).appliedDiscount?.id).toBe(id);
    expect((await quote(database.db, g, b, ee)).appliedDiscount).toBeNull();
    expect((await quote(database.db, g, c, ee)).appliedDiscount).toBeNull();
    await sql`UPDATE promotions SET max_riders = 2 WHERE promotion_id = ${id}`.execute(database.db);
    // c matched first (member since 1 Nov), so c enters before b.
    expect(await database.db.transaction().execute((trx) => recount(trx, g, id, NOW))).toEqual([c]);
    expect((await quote(database.db, g, c, ee)).appliedDiscount?.id).toBe(id);
    expect((await quote(database.db, g, b, ee)).appliedDiscount).toBeNull();
  });
});
