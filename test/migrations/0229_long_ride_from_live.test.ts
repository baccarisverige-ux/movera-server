import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/** v0.18.236 (contract.json#longRide): 0229 adds four nullable columns and one partial index on a database with rides. */
let database: TestDatabase | undefined;
let live: string | undefined;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("0229 on a database at everything below it", () => {
  it("an old ride is untouched, the columns and the index are there; runs again as a no-op", async () => {
    expect(execFileSync("python3", ["tools/check_migrations.py", "migrations/0229_long_ride.sql"], { encoding: "utf8" })).toContain("0 finding(s)");
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0229-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(0229|02[3-9]\d|0[3-9]\d\d)_[^/]*\.sql$/.test(src) });
    expect((await migrate(database.pool, live)).every((f) => f < "0229")).toBe(true);
    const q = (text: string, values: unknown[] = []) => database!.pool.query(text, values);
    await q(`INSERT INTO riders (rider_id, phone) VALUES ('rdr_m19', '+46700002290')`);
    await q(`INSERT INTO trips (trip_id, rider_id, zone_id, kind, category_id, status, pickup, dropoff, currency, fare_minor, booked_fare_minor, payment_method)
      VALUES ('trp_m19', 'rdr_m19', 'stockholm', 'live', 'standard', 'completed', '{"lat":59.33,"lng":18.06,"address":"a"}', '{"lat":59.33,"lng":18.07,"address":"b"}', 'SEK', 700, 700, 'cash')`);
    const before = (await q(`SELECT * FROM trips WHERE trip_id = 'trp_m19'`)).rows[0];
    expect((await migrate(database.pool)).filter((f) => f.startsWith("0229_"))).toEqual(["0229_long_ride.sql"]);
    expect((await q(`SELECT * FROM trips WHERE trip_id = 'trp_m19'`)).rows[0]).toEqual({ ...before, long_ride: null, left_route_at: null, long_ride_plan: null });
    expect((await q(`SELECT is_nullable FROM information_schema.columns WHERE table_name = 'route_quotes' AND column_name = 'route_source'`)).rows).toEqual([{ is_nullable: "YES" }]);
    for (const statement of splitSql(readFileSync(join(MIGRATIONS_DIR, "0229_long_ride.sql"), "utf8"))) await q(statement);
    expect((await q(`SELECT indisvalid FROM pg_index WHERE indexrelid = 'trips_long_ride_idx'::regclass`)).rows).toEqual([{ indisvalid: true }]);
  });
});
