import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertTrip } from "../support/seed.js";

/**
 * v0.18.223 (CARD-APPLEPAY): migration 0172 on a copy of the LIVE database (at 0170_receipt_numbers), after the
 * pickup-circle 0171 that ships first. Live trips (cash and an old card row) keep every value, the new columns are null,
 * the new tables are empty, a further start applies nothing and the file run again changes nothing (additive, IF NOT EXISTS).
 */
let database: TestDatabase;
let live: string;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("0171 then 0172 on a database at 0170 (the live server)", () => {
  it("0001 → 0170 with live trips; then exactly 0171 + 0172; old rows unchanged; then nothing; the file again is a no-op", async () => {
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0170-card-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(017[1-9]|01[8-9]\d|0[2-9]\d\d)_[^/]*\.sql$/.test(src) });
    expect((await migrate(database.pool, live)).at(-1)).toBe("0170_receipt_numbers.sql");
    const q = (sql: string) => database.pool.query(sql);
    await q(`INSERT INTO riders (rider_id, phone) VALUES ('rdr_live_card', '+46730000201')`);
    await insertTrip(database.db, "rdr_live_card", { tripId: "trp_live_card", status: "completed" });
    await q(`UPDATE trips SET payment_method = 'cash', payment_status = 'captured' WHERE trip_id = 'trp_live_card'`);
    const before = (await q(`SELECT * FROM trips ORDER BY trip_id`)).rows;

    // Merge-proof (Fable rehearsal): later branches add 0185+; only this file's range is asserted.
    expect((await migrate(database.pool)).filter((f) => f < "0185")).toEqual(["0171_pickup_lock.sql", "0172_card_payments.sql", "0173_airport_pickups.sql", "0174_payout_adjustments.sql", "0175_card_review_fixes.sql", "0176_refund_destination_card.sql", "0177_card_transfer_refusals.sql", "0178_card_testing_limits.sql", "0179_bank_change_hold.sql", "0180_phone_change_tries.sql", "0181_admin_totp.sql", "0182_second_approval.sql", "0183_admin_audit_append_only.sql", "0184_refund_reason.sql"]);
    const after = (await q(`SELECT * FROM trips ORDER BY trip_id`)).rows;
    expect(after).toEqual(before.map((r) => ({ ...r, payment_intent_id: null, hold_amount_minor: null, hold_expires_at: null, card_state: null, card_captured_minor: null, card_available_on: null, ride_profile: null, driver_refund_taken_minor: "0" /* 0184 (P1 step 5) */, payment_card_brand: null, payment_card_last4: null /* 0213 (P1 step 8b) */, long_ride: null, left_route_at: null, long_ride_plan: null /* 0219 */ })));
    for (const table of ["rider_stripe_customers", "rider_cards", "rider_card_debts", "driver_payout_accounts", "card_transfers", "card_disputes", "card_alerts", "card_ops", "card_transfer_items", "card_job_failures", "trip_card_holds", "card_dispute_adjustments"]) {
      expect((await q(`SELECT count(*)::int AS n FROM ${table}`)).rows).toEqual([{ n: 0 }]);
    }
    // No card number / CVC column anywhere: ids, brand and last 4 only.
    const cardCols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'rider_cards' ORDER BY ordinal_position`)).rows.map((r) => r["column_name"]);
    expect(cardCols).toEqual(["payment_method_id", "rider_id", "brand", "last4", "created_at", "removed_at", "consent_text", "consent_at", "exp_month", "exp_year"]);
    // The card state CHECK holds (and leaves the old payment_status values alone).
    await expect(q(`UPDATE trips SET card_state = 'nonsense' WHERE trip_id = 'trp_live_card'`)).rejects.toThrow();

    expect(await migrate(database.pool)).toEqual([]);
    for (const statement of splitSql(readFileSync(join(MIGRATIONS_DIR, "0172_card_payments.sql"), "utf8"))) await q(statement);
    expect((await q(`SELECT * FROM trips ORDER BY trip_id`)).rows).toEqual(after);
  });
});
