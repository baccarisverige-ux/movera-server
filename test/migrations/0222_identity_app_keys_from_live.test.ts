import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/** Job 33: 0222 adds one empty table on a database at everything below it, changes no other table, and runs again as a no-op. */
let database: TestDatabase | undefined;
let live: string | undefined;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("0222 on a database at everything below it", () => {
  it("adds only the one table, empty; runs again; the undo removes it", async () => {
    const file = "0222_identity_app_keys.sql";
    expect(execFileSync("python3", ["tools/check_migrations.py", `migrations/${file}`], { encoding: "utf8" })).toContain("0 finding(s)");
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0222-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(022[2-9]|02[3-9]\d|0[3-9]\d\d)_[^/]*\.sql$/.test(src) });
    await migrate(database.pool, live);
    const columns = async () => (await database!.pool.query("SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2")).rows as Array<{ table_name: string }>;
    const before = await columns();
    const text = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    // Only 0222 itself, so a later file never changes this test. Twice: the second run changes nothing.
    for (let i = 0; i < 2; i++) for (const statement of splitSql(text)) await database.pool.query(statement);
    const after = await columns();
    expect(after.filter((c) => c.table_name !== "identity_app_keys")).toEqual(before);
    expect([...new Set(after.filter((c) => c.table_name === "identity_app_keys").map((c) => c.table_name))]).toEqual(["identity_app_keys"]);
    expect((await database.pool.query("SELECT count(*)::int AS n FROM identity_app_keys")).rows).toEqual([{ n: 0 }]);
    for (const line of text.split("-- undo:\n")[1]!.trim().split("\n")) await database.pool.query(line.replace(/^-- /, ""));
    expect(await columns()).toEqual(before);
  });
});
