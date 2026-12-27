import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * 0234_driver_location_heard.sql reaches a database where 0250 has already run. The next start applies it, once, and
 * nothing else of before; a driver's place that is there stays as it is: not wide, with no heard time and no good place.
 */
const LATE = "0234_driver_location_heard.sql";
const COLUMNS = ["good_accuracy", "good_at", "heard_at", "heard_lat", "heard_lng", "heard_measured_at", "heard_zone_id", "no_width", "wide"];
let database: TestDatabase;
let before: string;

beforeAll(async () => {
  database = await freshDatabase({ migrated: false });
  before = mkdtempSync(join(tmpdir(), "movera-before-0234-"));
  // The database of today: every step up to 0250 except 0234.
  cpSync(MIGRATIONS_DIR, before, { recursive: true, filter: (src) => { const step = /(\d{4}_[a-z0-9_]+\.sql)$/.exec(src)?.[1]; return !step || (step !== LATE && step < "0251"); } });
});
afterAll(async () => {
  rmSync(before, { recursive: true, force: true });
  await database.drop();
});

const newColumns = async () => (await database.pool.query("SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name IN ('driver_locations', 'trip_locations') AND column_name = ANY($1) ORDER BY column_name", [COLUMNS])).rows;

describe("0234 on a database already at 0250", () => {
  it("runs on the next start, once, and changes no row that is there", async () => {
    const first = await migrate(database.pool, before);
    expect(first.at(-1)).toBe("0250_old_contact_person.sql");
    expect(first).toContain("0232_complete_preview_price_key.sql");
    expect(first).not.toContain(LATE);
    expect(await newColumns()).toEqual([]);
    // One place and one point of a ride from before the step, without their driver and ride (only the rows matter here).
    const client = await database.pool.connect();
    try {
      await client.query("SET session_replication_role = replica");
      await client.query(`INSERT INTO driver_locations (driver_id, lat, lng, accuracy, moving, measured_at, received_at)
        VALUES ('drv_before', 59.33, 18.06, 12, false, now(), now())`);
      await client.query(`INSERT INTO trip_locations (trip_id, driver_id, measured_at, lat, lng, accuracy, moving) VALUES ('trp_before', 'drv_before', now(), 59.33, 18.06, 0, false)`);
    } finally {
      client.release(true);
    }
    const row = async () => (await database.pool.query("SELECT * FROM driver_locations WHERE driver_id = 'drv_before'")).rows[0];
    const point = async () => (await database.pool.query("SELECT * FROM trip_locations WHERE trip_id = 'trp_before'")).rows[0];
    const old = await row(), oldPoint = await point();

    const second = await migrate(database.pool);
    expect(second[0]).toBe(LATE);
    expect(second.slice(1).every((name) => name > "0250_~")).toBe(true);
    expect(await newColumns()).toEqual([
      { column_name: "good_accuracy", data_type: "double precision", is_nullable: "YES", column_default: null },
      { column_name: "good_at", data_type: "timestamp with time zone", is_nullable: "YES", column_default: null },
      { column_name: "heard_at", data_type: "timestamp with time zone", is_nullable: "YES", column_default: null },
      { column_name: "heard_lat", data_type: "double precision", is_nullable: "YES", column_default: null },
      { column_name: "heard_lng", data_type: "double precision", is_nullable: "YES", column_default: null },
      { column_name: "heard_measured_at", data_type: "timestamp with time zone", is_nullable: "YES", column_default: null },
      { column_name: "heard_zone_id", data_type: "text", is_nullable: "YES", column_default: null },
      { column_name: "no_width", data_type: "boolean", is_nullable: "YES", column_default: null },
      { column_name: "wide", data_type: "boolean", is_nullable: "NO", column_default: "false" },
    ]);
    expect(await row()).toEqual({ ...old, heard_at: null, wide: false, good_at: null, good_accuracy: null, heard_lat: null, heard_lng: null, heard_measured_at: null, heard_zone_id: null });
    expect(await point()).toEqual({ ...oldPoint, no_width: null });

    expect(await migrate(database.pool)).toEqual([]);
  });
});
