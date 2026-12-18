import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * P1 step 8(b) (Fable B1-B8): 0213 adds trips.payment_card_brand / payment_card_last4 (nullable; CHECKs NOT VALID then
 * VALIDATE). Merge-proof like 0212: the base is EVERYTHING below 0213 that exists, and only 0213 is asserted.
 */
let database: TestDatabase | undefined;
let live: string | undefined;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("0213 on a database at everything below it", () => {
  it("adds the two nullable trip columns with their checks, validated; runs again as a no-op", async () => {
    expect(execFileSync("python3", ["tools/check_migrations.py", "migrations/0213_trip_card_shown.sql"], { encoding: "utf8" })).toContain("0 finding(s)");
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0213-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(021[3-9]|02[2-9]\d|0[3-9]\d\d)_[^/]*\.sql$/.test(src) });
    expect((await migrate(database.pool, live)).every((f) => f < "0213")).toBe(true);
    const q = (text: string, values: unknown[] = []) => database!.pool.query(text, values);
    expect((await migrate(database.pool)).filter((f) => f.startsWith("021") && f >= "0213")).toEqual(["0213_trip_card_shown.sql"]);
    const cols = await q(`SELECT column_name, is_nullable, data_type FROM information_schema.columns WHERE table_name = 'trips' AND column_name LIKE 'payment_card_%' ORDER BY column_name`);
    expect(cols.rows).toEqual([
      { column_name: "payment_card_brand", is_nullable: "YES", data_type: "text" },
      { column_name: "payment_card_last4", is_nullable: "YES", data_type: "text" },
    ]);
    const checks = await q(`SELECT conname, convalidated FROM pg_constraint WHERE conname LIKE 'trips_payment_card_%' ORDER BY conname`);
    expect(checks.rows).toEqual([
      { conname: "trips_payment_card_brand_check", convalidated: true },
      { conname: "trips_payment_card_last4_check", convalidated: true },
    ]);
    for (const statement of splitSql(readFileSync(join(MIGRATIONS_DIR, "0213_trip_card_shown.sql"), "utf8"))) await q(statement);
    expect((await q(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname LIKE 'trips_payment_card_%'`)).rows).toEqual([{ n: 2 }]);
  });
});
