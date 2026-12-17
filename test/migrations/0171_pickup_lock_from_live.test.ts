import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * v0.18.222 (PICKUP-LOCK-S): migration 0171 from the LIVE starting point. Production is at 0170_receipt_numbers (#394,
 * deployed). From a database migrated 0001 → 0170 only, with live-like quote rows in it, the next start applies exactly
 * 0171, the old rows keep every value (both new columns null), a further start applies nothing, and the file itself
 * run again statement by statement changes nothing (idempotent: IF NOT EXISTS everywhere).
 */
let database: TestDatabase;
let live: string;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

const columns = async (q: (sql: string) => Promise<{ rows: Array<Record<string, unknown>> }>) =>
  (await q(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'quotes' ORDER BY ordinal_position`)).rows;

describe("0171_pickup_lock on a database at 0170 (the live server)", () => {
  it("0001 → 0170, live quotes; then exactly 0171; then nothing; the file again is a no-op", async () => {
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0170-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(017[1-9]|01[8-9]\d|0[2-9]\d\d)_[^/]*\.sql$/.test(src) });
    const first = await migrate(database.pool, live);
    expect(first[0]).toBe("0001_foundation.sql");
    expect(first.at(-1)).toBe("0170_receipt_numbers.sql");
    const q = (sql: string, args: unknown[] = []) => database.pool.query(sql, args);

    // A live quote from before the deploy (Z001 is seeded by the migrations), unused and used.
    await q(`INSERT INTO riders (rider_id, phone) VALUES ('rdr_live1', '+46730000101')`);
    for (const [id, used] of [["qte_live1", null], ["qte_live2", "2026-12-13T09:59:00Z"]] as const) {
      await q(
        `INSERT INTO quotes (quote_id, rider_id, zone_id, category_id, kind, pickup, dropoff, stops, distance_meters, duration_seconds, route_source, surge_multiplier, price_extras, currency, total_minor, fare_lines, driver_earnings_minor, pricing_version, expires_at, used_at, created_at)
         VALUES ($1, 'rdr_live1', 'Z001', 'economy', 'live', '{"lat":59.33,"lng":18.06}', '{"lat":59.35,"lng":18.08}', '[]', 8000, 1080, 'osrm', 1, '{}', 'SEK', 24500, '[]', 17000, 3, '2026-12-13T10:05:00Z', $2, '2026-12-13T10:00:00Z')`,
        [id, used],
      );
    }
    const before = (await q(`SELECT * FROM quotes ORDER BY quote_id`)).rows;

    // v0.18.223: 0172_card_payments (CARD-APPLEPAY) and v0.18.224: 0173_airport_pickups follow in the same start.
    // Merge-proof (Fable rehearsal): later branches add 0185+; only this file's range is asserted.
    expect((await migrate(database.pool)).filter((f) => f < "0185")).toEqual(["0171_pickup_lock.sql", "0172_card_payments.sql", "0173_airport_pickups.sql", "0174_payout_adjustments.sql", "0175_card_review_fixes.sql", "0176_refund_destination_card.sql", "0177_card_transfer_refusals.sql", "0178_card_testing_limits.sql", "0179_bank_change_hold.sql", "0180_phone_change_tries.sql", "0181_admin_totp.sql", "0182_second_approval.sql", "0183_admin_audit_append_only.sql", "0184_refund_reason.sql"]);
    const after = (await q(`SELECT * FROM quotes ORDER BY quote_id`)).rows;
    expect(after).toEqual(before.map((r) => ({ ...r, batch_id: null, lock_root_id: null, surge_until: null, pickup_lock_meters: null })));
    const cols = await columns(q);
    expect(cols.filter((c) => ["batch_id", "lock_root_id", "pickup_lock_meters", "surge_until"].includes(c["column_name"] as string))).toEqual([
      { column_name: "batch_id", data_type: "text", is_nullable: "YES", column_default: null },
      { column_name: "lock_root_id", data_type: "text", is_nullable: "YES", column_default: null },
      { column_name: "surge_until", data_type: "text", is_nullable: "YES", column_default: null },
      { column_name: "pickup_lock_meters", data_type: "integer", is_nullable: "YES", column_default: null },
    ]);
    const index = async () => (await q(`SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'quotes_batch'`)).rows;
    expect(await index()).toEqual([{ valid: true, def: "CREATE INDEX quotes_batch ON public.quotes USING btree (batch_id) WHERE (batch_id IS NOT NULL)" }]);

    // A further start applies nothing.
    expect(await migrate(database.pool)).toEqual([]);
    // The file run again, statement by statement as the runner does for a no-transaction file: no change, no error.
    const statements = readFileSync(join(MIGRATIONS_DIR, "0171_pickup_lock.sql"), "utf8")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    expect(statements).toHaveLength(5);
    for (const statement of statements) await q(statement);
    expect(await columns(q)).toEqual(cols);
    expect(await index()).toHaveLength(1);
    expect((await q(`SELECT * FROM quotes ORDER BY quote_id`)).rows).toEqual(after);
  });
});
