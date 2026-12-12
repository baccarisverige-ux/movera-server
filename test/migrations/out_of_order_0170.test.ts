import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * Second Fable review S7 (v0.18.209 server #376): 0170_receipt_numbers.sql merges before the open branches' 0163-0169
 * (groups, home cards, new categories, promotions). The migrator applies every file not applied yet, by name, so a
 * lower-numbered file that arrives AFTER 0170 was applied still runs, once, and 0170 is not run again.
 */
let database: TestDatabase;
let dir: string;

beforeAll(async () => {
  database = await freshDatabase({ migrated: false });
  dir = mkdtempSync(join(tmpdir(), "movera-migrations-"));
  cpSync(MIGRATIONS_DIR, dir, { recursive: true });
});
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await database.drop();
});

describe("a lower-numbered migration arriving after 0170", () => {
  it("is applied on the next start; nothing else runs again", async () => {
    const first = await migrate(database.pool, dir);
    expect(first).toContain("0170_receipt_numbers.sql");
    for (const name of ["0163_out_of_order_probe.sql", "0169_out_of_order_probe.sql"]) {
      writeFileSync(join(dir, name), `CREATE TABLE IF NOT EXISTS probe_${name.slice(0, 4)} (x integer);\n\n-- undo:\n-- DROP TABLE IF EXISTS probe_${name.slice(0, 4)};\n`);
    }
    expect(await migrate(database.pool, dir)).toEqual(["0163_out_of_order_probe.sql", "0169_out_of_order_probe.sql"]);
    expect(await migrate(database.pool, dir)).toEqual([]);
    const tables = await database.pool.query("SELECT to_regclass('receipt_sequences') AS r, to_regclass('probe_0163') AS a, to_regclass('probe_0169') AS b");
    expect(tables.rows[0]).toEqual({ r: "receipt_sequences", a: "probe_0163", b: "probe_0169" });
  });
});
