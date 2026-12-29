import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertRider, insertTrip } from "../support/seed.js";
import { debtsByCurrency, feeIntoWallet } from "../../src/riders/debt.js";
import { creditWallet } from "../../src/riders/wallet.js";
import { createVoucher, redeemVoucher, type VoucherInput } from "../../src/promotions/vouchers.js";
import { listVouchers } from "../../src/promotions/voucherList.js";
import { NOW } from "./fixtures/world.js";

/**
 * v0.18.213 draft (owner change 2026-12-09): a voucher is redeemed on the Wallet screen and CREDITS the rider's wallet
 * (Movera-funded); never a ride discount. POST /rider/vouchers/redeem { code }.
 */
let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.drop();
});

const MARKETING = { subjectId: "adm_finance", role: "finance", perms: ["finance.edit"] };
const input = (code: string, o: Partial<VoucherInput> = {}): VoucherInput => ({
  code, country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", amountMinor: 5000, maxUsesTotal: 100, budgetMinor: 500000,
  startsLocal: "2026-12-01T00:00", endsLocal: "2026-12-31T00:00", ...o,
});
/** v0.18.343 (promotions.vouchers.moneyRules.riderCountry): only a rider of the code's country (SE) redeems it. */
const seRider = async () => {
  const id = await insertRider(database.db);
  await database.db.updateTable("riders").set({ last_seen_zone_id: "Z001" }).where("rider_id", "=", id).execute();
  return id;
};
const make = (code: string, o: Partial<VoucherInput> = {}) => database.db.transaction().execute((trx) => createVoucher(trx, MARKETING, input(code, o), NOW));
const redeem = (riderId: string, code: string, at = NOW) => database.db.transaction().execute((trx) => redeemVoucher(trx, riderId, code, at));
const wallet = async (riderId: string) => {
  const b = await sql<{ b: string }>`SELECT balance_minor AS b FROM rider_wallets WHERE rider_id = ${riderId} AND currency = 'SEK'`.execute(database.db);
  const e = await sql<{ kind: string; amount_minor: string }>`SELECT kind, amount_minor FROM wallet_entries WHERE rider_id = ${riderId} ORDER BY at, entry_id`.execute(database.db);
  return { balance: Number(b.rows[0]?.b ?? 0), entries: e.rows };
};

describe("vouchers (wallet credit)", () => {
  it("voucher_create_unique_code (case-insensitive) + required limits + audit", async () => {
    const v = await make("Winter-26");
    expect(v.code).toBe("WINTER-26");
    await expect(make("winter-26")).rejects.toMatchObject({ code: "conflict", options: { reason: "voucher_code_taken" } });
    await expect(make("a b")).rejects.toMatchObject({ options: { reason: "voucher_code_invalid" } });
    await expect(make("NO-LIMIT", { maxUsesTotal: null })).rejects.toMatchObject({ options: { reason: "fraud_limits_required" } });
    await expect(database.db.transaction().execute((trx) => createVoucher(trx, { subjectId: "adm_v", role: "viewer", perms: ["riders.read"] }, input("VIEWER-1"), NOW))).rejects.toMatchObject({ code: "forbidden" });
    const audit = await sql<{ action: string }>`SELECT action FROM admin_audit WHERE target_id = ${v.voucher_id}`.execute(database.db);
    expect(audit.rows).toEqual([{ action: "voucher.create" }]);
  });

  it("redeem_credits_wallet + redeem_idempotent_per_rider_code", async () => {
    await make("GIFT-50");
    const rider = await seRider();
    const first = await redeem(rider, " gift-50 ");
    expect(first).toMatchObject({ code: "GIFT-50", credited: { amountMinor: 5000, currency: "SEK" }, balance: { amountMinor: 5000, currency: "SEK" }, alreadyRedeemed: false });
    const again = await redeem(rider, "GIFT-50", new Date(NOW.getTime() + 60_000));
    expect(again).toMatchObject({ credited: { amountMinor: 5000 }, balance: { amountMinor: 5000 }, alreadyRedeemed: true, redeemedAt: first.redeemedAt });
    expect(await wallet(rider)).toEqual({ balance: 5000, entries: [{ kind: "adjustment", amount_minor: "5000" }] });
    const audit = await sql<{ n: string }>`SELECT count(*) AS n FROM admin_audit WHERE action = 'voucher.redeem' AND admin_id IS NULL AND detail->>'riderId' = ${rider}`.execute(database.db);
    expect(audit.rows[0]!.n).toBe("1");
  });

  it("redeem_total_limit_used + redeem_budget_used + parallel riders never both take the last use", async () => {
    await make("ONLY-TWO", { maxUsesTotal: 2 });
    const [a, b, c, d] = [await seRider(), await seRider(), await seRider(), await seRider()];
    await redeem(a, "ONLY-TWO");
    const race = await Promise.allSettled([redeem(b, "ONLY-TWO"), redeem(c, "ONLY-TWO")]);
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(race.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "conflict", options: { reason: "voucher_used" } } });
    await make("SMALL-BUDGET", { amountMinor: 3000, budgetMinor: 5000 });
    await redeem(d, "SMALL-BUDGET");
    await expect(redeem(a, "SMALL-BUDGET")).rejects.toMatchObject({ options: { reason: "voucher_used" } });
    const v = await sql<{ uses: number; paid_minor: string }>`SELECT uses, paid_minor FROM vouchers WHERE code = 'ONLY-TWO'`.execute(database.db);
    expect(v.rows[0]).toEqual({ uses: 2, paid_minor: "10000" });
  });

  it("redeem_expired + redeem_invalid (unknown, malformed, paused, not started, zone local end)", async () => {
    await make("OLD-ONE", { startsLocal: "2026-11-01T00:00", endsLocal: "2026-12-15T13:00" });
    await make("LATER-1", { startsLocal: "2026-12-20T00:00" });
    const p = await make("PAUSED-1");
    await sql`UPDATE vouchers SET status = 'paused' WHERE voucher_id = ${p.voucher_id}`.execute(database.db);
    const rider = await seRider();
    // Stockholm 13:00 = 12:00 UTC: NOW (12:00 UTC) is the end itself, so expired.
    await expect(redeem(rider, "OLD-ONE")).rejects.toMatchObject({ code: "conflict", options: { reason: "voucher_expired" } });
    await expect(redeem(rider, "OLD-ONE", new Date(NOW.getTime() - 1000))).resolves.toMatchObject({ alreadyRedeemed: false });
    for (const code of ["NOPE-0000", "x", "LATER-1", "PAUSED-1"]) {
      await expect(redeem(rider, code)).rejects.toMatchObject({ code: "invalid_request", options: { reason: "voucher_invalid" } });
    }
    expect((await wallet(rider)).balance).toBe(5000);
  });
});

describe("a voucher on a wallet below 0 (L-VOUCHER-NEG-WALLET)", () => {
  /** Two unpaid fees of 40 and 25 kr, the older one first: the wallet stands at -65.00. */
  async function owing(): Promise<{ rider: string; older: string; newer: string }> {
    const rider = await seRider();
    const fee = async (amountMinor: number, daysAgo: number) => {
      const tripId = await insertTrip(database.db, rider, { status: "cancelled_by_rider" });
      const at = new Date(NOW.getTime() - daysAgo * 86_400_000);
      await database.db.transaction().execute(async (trx) => {
        await trx.insertInto("rider_fees").values({ trip_id: tripId, rider_id: rider, kind: "cancel", currency: "SEK", amount_minor: amountMinor, status: "owed", created_at: at }).execute();
        await feeIntoWallet(trx, { tripId, riderId: rider, amount: { amountMinor, currency: "SEK" }, at }, at);
      });
      return tripId;
    };
    return { rider, older: await fee(4000, 2), newer: await fee(2500, 1) };
  }
  const statusOf = async (tripId: string) => (await database.db.selectFrom("rider_fees").select("status").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).status;

  it("covers every fee: the fees are paid in the records, as an admin's credit does, and nothing is owed", async () => {
    await make("NEG-100", { amountMinor: 10_000 });
    const { rider, older, newer } = await owing();
    expect(await redeem(rider, "NEG-100")).toMatchObject({ credited: { amountMinor: 10_000 }, balance: { amountMinor: 3500 }, alreadyRedeemed: false });
    expect([await statusOf(older), await statusOf(newer)]).toEqual(["paid", "paid"]);
    expect(await debtsByCurrency(database.db, rider)).toEqual([]);
    expect((await wallet(rider)).entries.map((e) => [e.kind, Number(e.amount_minor)])).toEqual([["fee", -4000], ["fee", -2500], ["adjustment", 10_000]]);
    await redeem(rider, "NEG-100");
    expect((await wallet(rider)).balance).toBe(3500);
  });

  it("covers only the oldest fee: that one is paid, the other stays owed, and the debt is what is left", async () => {
    await make("NEG-40", { amountMinor: 4000 });
    const { rider, older, newer } = await owing();
    expect((await redeem(rider, "NEG-40")).balance.amountMinor).toBe(-2500);
    expect([await statusOf(older), await statusOf(newer)]).toEqual(["paid", "owed"]);
    expect(await debtsByCurrency(database.db, rider)).toMatchObject([{ amountMinor: 2500, currency: "SEK", sourceTripId: newer }]);
  });

  it.each([1000, 4000, 5000, 6500, 9000])("a voucher of %i leaves the records exactly as an admin's credit of the same amount", async (amountMinor) => {
    await make(`NEG-SAME-${amountMinor}`, { amountMinor });
    const [byVoucher, byAdmin] = [await owing(), await owing()];
    await redeem(byVoucher.rider, `NEG-SAME-${amountMinor}`);
    await database.db.transaction().execute((trx) => creditWallet(trx, byAdmin.rider, { amountMinor, currency: "SEK" }, null, NOW, "adjustment"));
    const seen = async (r: typeof byAdmin) => ({ ...(await wallet(r.rider)), fees: [await statusOf(r.older), await statusOf(r.newer)] });
    expect(await seen(byVoucher)).toEqual(await seen(byAdmin));
  });
});

describe("GET /admin/vouchers (list)", () => {
  it("admin_voucher_list_filters_and_paging: country, status (ended by time too), newest first, cursor pages", async () => {
    const at = (m: number) => new Date(NOW.getTime() + m * 1000);
    const mk = (code: string, o: Partial<VoucherInput>, m: number) => database.db.transaction().execute((trx) => createVoucher(trx, MARKETING, input(code, o), at(m)));
    await mk("LIST-FR-1", { country: "FR", currency: "EUR", timeZone: "Europe/Paris" }, 1);
    const p = await mk("LIST-FR-2", { country: "FR", currency: "EUR", timeZone: "Europe/Paris" }, 2);
    await mk("LIST-FR-3", { country: "FR", currency: "EUR", timeZone: "Europe/Paris", startsLocal: "2026-11-01T00:00", endsLocal: "2026-12-01T00:00" }, 3);
    await mk("LIST-FR-4", { country: "FR", currency: "EUR", timeZone: "Europe/Paris" }, 4);
    await sql`UPDATE vouchers SET status = 'paused' WHERE voucher_id = ${p.voucher_id}`.execute(database.db);
    const all = await listVouchers(database.db, { country: "FR", limit: 2 }, NOW);
    expect(all.items.map((v) => v.code)).toEqual(["LIST-FR-4", "LIST-FR-3"]);
    expect(all.nextCursor).toEqual(expect.any(String));
    const next = await listVouchers(database.db, { country: "FR", limit: 2, cursor: all.nextCursor! }, NOW);
    expect(next.items.map((v) => v.code)).toEqual(["LIST-FR-2", "LIST-FR-1"]);
    expect(next.nextCursor).toBeNull();
    expect((await listVouchers(database.db, { country: "FR", status: "ended" }, NOW)).items.map((v) => v.code)).toEqual(["LIST-FR-3"]);
    expect((await listVouchers(database.db, { country: "FR", status: "paused" }, NOW)).items.map((v) => v.code)).toEqual(["LIST-FR-2"]);
    expect((await listVouchers(database.db, { country: "FR", status: "running" }, NOW)).items.map((v) => v.code)).toEqual(["LIST-FR-4", "LIST-FR-1"]);
    const one = (await listVouchers(database.db, { country: "FR", status: "paused" }, NOW)).items[0]!;
    expect(one).toMatchObject({ voucherId: p.voucher_id, status: "paused", country: "FR", currency: "EUR", amountMinor: 5000, maxUsesTotal: 100, budgetMinor: 500000, uses: 0, paid: { amountMinor: 0, currency: "EUR" } });
    await expect(listVouchers(database.db, { cursor: "garbage" }, NOW)).rejects.toMatchObject({ options: { reason: "invalid_cursor" } });
  });
});
