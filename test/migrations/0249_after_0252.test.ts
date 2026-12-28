import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * 0249_driver_bank_details.sql reaches a database where later steps (up to 0252) have already run. The next start applies
 * it, once; a driver that is there stays as he is and has no bank typed.
 */
const LATE = "0249_driver_bank_details.sql";
let database: TestDatabase;
let before: string;

beforeAll(async () => {
  database = await freshDatabase({ migrated: false });
  before = mkdtempSync(join(tmpdir(), "movera-before-0249-"));
  cpSync(MIGRATIONS_DIR, before, { recursive: true, filter: (src) => { const step = /(\d{4}_[a-z0-9_]+\.sql)$/.exec(src)?.[1]; return !step || (step !== LATE && step < "0253"); } });
});
afterAll(async () => {
  rmSync(before, { recursive: true, force: true });
  await database.drop();
});

const bankTables = async () => (await database.pool.query("SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'driver_bank_details%' ORDER BY 1")).rows.map((r) => r.table_name as string);

describe("0249 on a database where later steps have run", () => {
  it("runs on the next start, once, and changes no driver that is there", async () => {
    const first = await migrate(database.pool, before);
    expect(first).toContain("0250_old_contact_person.sql");
    expect(first).not.toContain(LATE);
    expect(await bankTables()).toEqual([]);
    await database.pool.query("INSERT INTO drivers (driver_id, first_name, last_name, phone, zone_ids) VALUES ('drv_before', 'Test', 'Driver', '+46700000001', '{stockholm}')");
    const row = async () => (await database.pool.query("SELECT * FROM drivers WHERE driver_id = 'drv_before'")).rows[0];
    const old = await row();

    const second = await migrate(database.pool);
    expect(second[0]).toBe(LATE);
    expect(second.slice(1).every((name) => name > "0252_~")).toBe(true);
    const tables = await bankTables();
    expect(tables).toContain("driver_bank_details");
    for (const table of tables) expect((await database.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n).toBe(0);
    expect(await row()).toMatchObject(old);

    expect(await migrate(database.pool)).toEqual([]);
  });
});
