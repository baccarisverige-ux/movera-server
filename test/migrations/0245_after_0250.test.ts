import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * Release 3: 0245_route_quote_line.sql reaches a database where 0250 has already run (release 2). The next start applies
 * it, once, and nothing else of before; the rows that are there stay as they are.
 */
const LATE = "0245_route_quote_line.sql";
let database: TestDatabase;
let before: string;

beforeAll(async () => {
  database = await freshDatabase({ migrated: false });
  before = mkdtempSync(join(tmpdir(), "movera-before-0245-"));
  // The database of release 2: every step up to 0250 except 0245.
  cpSync(MIGRATIONS_DIR, before, { recursive: true, filter: (src) => { const step = /(\d{4}_[a-z0-9_]+\.sql)$/.exec(src)?.[1]; return !step || (step !== LATE && step < "0251"); } });
});
afterAll(async () => {
  rmSync(before, { recursive: true, force: true });
  await database.drop();
});

const lineColumn = async () => (await database.pool.query("SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'route_quotes' AND column_name = 'route_polyline'")).rows;

describe("0245 on a database already at 0250", () => {
  it("runs on the next start, once, and changes no row that is there", async () => {
    const first = await migrate(database.pool, before);
    expect(first.at(-1)).toBe("0250_old_contact_person.sql");
    expect(first).toContain("0242_ride_check_details.sql");
    expect(first).not.toContain(LATE);
    expect(await lineColumn()).toEqual([]);
    // One price from before the step, without its ride (only the row matters here).
    const client = await database.pool.connect();
    try {
      await client.query("SET session_replication_role = replica");
      await client.query(`INSERT INTO route_quotes (route_quote_id, trip_id, trip_version, dropoff, stops, distance_meters, duration_seconds, currency, total_minor, difference_minor, fare_lines, driver_earnings_minor, expires_at, created_at)
        VALUES ('rqt_before', 'trp_before', 1, '{}', '[]', 8000, 1080, 'SEK', 20000, 1000, '[]', 15000, now(), now())`);
    } finally {
      client.release(true);
    }
    const row = async () => (await database.pool.query("SELECT * FROM route_quotes WHERE route_quote_id = 'rqt_before'")).rows[0];
    const old = await row();

    const second = await migrate(database.pool);
    expect(second[0]).toBe(LATE);
    expect(second.slice(1).every((name) => name > "0250_~")).toBe(true);
    expect(await lineColumn()).toEqual([{ data_type: "text", is_nullable: "YES", column_default: null }]);
    expect(await row()).toEqual({ ...old, route_polyline: null });

    expect(await migrate(database.pool)).toEqual([]);
  });
});
