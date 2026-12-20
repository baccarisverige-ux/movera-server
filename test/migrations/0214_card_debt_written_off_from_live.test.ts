import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * v0.18.230 L-ERASED-DEBT-WRITEOFF (contract.json#debtWallet.erasedRider; spec section 4 test 13): 0214 adds
 * rider_card_debts.written_off_at / written_off_by (nullable) and widens the status CHECK with 'written_off' (NOT VALID,
 * then VALIDATE). Merge-proof like 0213: the base is EVERYTHING below 0214 that exists, with rows of every old status;
 * only 0214 is asserted.
 */
let database: TestDatabase | undefined;
let live: string | undefined;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("0214 on a database at everything below it", () => {
  it("old rows stay valid, written_off is accepted, a bad status is still refused; runs again as a no-op", async () => {
    expect(execFileSync("python3", ["tools/check_migrations.py", "migrations/0214_card_debt_written_off.sql"], { encoding: "utf8" })).toContain("0 finding(s)");
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0214-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(021[4-9]|02[2-9]\d|0[3-9]\d\d)_[^/]*\.sql$/.test(src) });
    expect((await migrate(database.pool, live)).every((f) => f < "0214")).toBe(true);
    const q = (text: string, values: unknown[] = []) => database!.pool.query(text, values);
    // Live rows of every old status (a rider and a trip each, the minimum columns).
    const statuses = ["open", "next_payment", "disputed", "paid", "waived"];
    for (const [i, status] of statuses.entries()) {
      await q(`INSERT INTO riders (rider_id, phone) VALUES ($1, $2)`, [`rdr_m14_${i}`, `+4670000214${i}`]);
      await q(
        `INSERT INTO trips (trip_id, rider_id, zone_id, kind, category_id, status, pickup, dropoff, currency, fare_minor, booked_fare_minor, payment_method)
         VALUES ($1, $2, 'stockholm', 'live', 'standard', 'completed', '{"lat":59.33,"lng":18.06,"address":"a"}', '{"lat":59.33,"lng":18.07,"address":"b"}', 'SEK', 700, 700, 'card')`,
        [`trp_m14_${i}`, `rdr_m14_${i}`],
      );
      await q(`INSERT INTO rider_card_debts (debt_id, rider_id, trip_id, currency, amount_minor, status, created_at) VALUES ($1, $2, $3, 'SEK', 700, $4, now())`, [`cdb_m14_${i}`, `rdr_m14_${i}`, `trp_m14_${i}`, status]);
    }
    expect((await migrate(database.pool)).filter((f) => f.startsWith("0214_"))).toEqual(["0214_card_debt_written_off.sql"]);
    const cols = await q(`SELECT column_name, is_nullable, data_type FROM information_schema.columns WHERE table_name = 'rider_card_debts' AND column_name LIKE 'written_off_%' ORDER BY column_name`);
    expect(cols.rows).toEqual([
      { column_name: "written_off_at", is_nullable: "YES", data_type: "timestamp with time zone" },
      { column_name: "written_off_by", is_nullable: "YES", data_type: "text" },
    ]);
    const check = await q(`SELECT convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'rider_card_debts_status_check'`);
    expect(check.rows).toHaveLength(1);
    expect(check.rows[0].convalidated).toBe(true);
    for (const s of [...statuses, "written_off"]) expect(check.rows[0].def).toContain(`'${s}'`);
    // Old rows untouched; the new status accepted with its two fields; any other word still refused.
    expect((await q(`SELECT status, written_off_at, written_off_by FROM rider_card_debts WHERE debt_id LIKE 'cdb_m14_%' ORDER BY debt_id`)).rows).toEqual(statuses.map((status) => ({ status, written_off_at: null, written_off_by: null })));
    await q(`UPDATE rider_card_debts SET status = 'written_off', written_off_at = now(), written_off_by = 'system:erased_rider' WHERE debt_id = 'cdb_m14_1'`);
    expect((await q(`SELECT status, written_off_by FROM rider_card_debts WHERE debt_id = 'cdb_m14_1'`)).rows).toEqual([{ status: "written_off", written_off_by: "system:erased_rider" }]);
    await expect(q(`UPDATE rider_card_debts SET status = 'lost' WHERE debt_id = 'cdb_m14_0'`)).rejects.toThrow(/rider_card_debts_status_check/);
    // Runs again as a no-op (a start that stopped half-way).
    for (const statement of splitSql(readFileSync(join(MIGRATIONS_DIR, "0214_card_debt_written_off.sql"), "utf8"))) await q(statement);
    expect((await q(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'rider_card_debts_status_check'`)).rows).toEqual([{ n: 1 }]);
    expect((await q(`SELECT count(*)::int AS n FROM rider_card_debts WHERE status = 'written_off'`)).rows).toEqual([{ n: 1 }]);
  });
});
