import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * 0232_complete_preview_price_key.sql reaches a database where 0250 has already run (release 3). The next start applies
 * it, once, and nothing else of before; a preview that is there stays as it is, with no key.
 */
const LATE = "0232_complete_preview_price_key.sql";
let database: TestDatabase;
let before: string;

beforeAll(async () => {
  database = await freshDatabase({ migrated: false });
  before = mkdtempSync(join(tmpdir(), "movera-before-0232-"));
  // The database of release 3: every step up to 0250 except 0232.
  cpSync(MIGRATIONS_DIR, before, { recursive: true, filter: (src) => { const step = /(\d{4}_[a-z0-9_]+\.sql)$/.exec(src)?.[1]; return !step || (step !== LATE && step < "0251"); } });
});
afterAll(async () => {
  rmSync(before, { recursive: true, force: true });
  await database.drop();
});

const keyColumn = async () => (await database.pool.query("SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'complete_previews' AND column_name = 'price_key'")).rows;

describe("0232 on a database already at 0250", () => {
  it("runs on the next start, once, and changes no row that is there", async () => {
    const first = await migrate(database.pool, before);
    expect(first.at(-1)).toBe("0250_old_contact_person.sql");
    expect(first).toContain("0245_route_quote_line.sql");
    expect(first).not.toContain(LATE);
    expect(await keyColumn()).toEqual([]);
    // One preview from before the step, without its ride (only the row matters here).
    const client = await database.pool.connect();
    try {
      await client.query("SET session_replication_role = replica");
      await client.query(`INSERT INTO complete_previews (trip_id, preview_id, driver_id, expires_at, early_end, fare_minor, wallet_minor, money, created_at)
        VALUES ('trp_before', 'cpv_before', 'drv_before', now(), false, 20000, 0, '{}', now())`);
    } finally {
      client.release(true);
    }
    const row = async () => (await database.pool.query("SELECT * FROM complete_previews WHERE preview_id = 'cpv_before'")).rows[0];
    const old = await row();

    const second = await migrate(database.pool);
    expect(second[0]).toBe(LATE);
    expect(second.slice(1).every((name) => name > "0250_~")).toBe(true);
    expect(await keyColumn()).toEqual([{ data_type: "text", is_nullable: "YES", column_default: null }]);
    expect(await row()).toEqual({ ...old, price_key: null });

    expect(await migrate(database.pool)).toEqual([]);
  });
});
