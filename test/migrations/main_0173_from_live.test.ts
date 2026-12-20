import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * Fable rebase rule (2026-12-15): a live database at server main (the airport release: 0171, then 0173_airport_pickups;
 * none of the card stack's files). The card stack's lower-numbered 0172 arrives AFTER 0173 was applied: one start
 * applies every file of the stack it has not run (0172 first, then the higher ones), once; a second start applies
 * nothing; 0173 is never run again. Migrations are never renumbered (main 0171 + 0173; stack 0172, 0174 onward).
 */
// Every file the "main" copy below leaves out (0172, 0174 and later), so a later migration joins the stack by itself.
const STACK = readdirSync(MIGRATIONS_DIR).filter((f) => /^(017[24-9]|01[8-9]\d|0[2-9]\d\d)_.*\.sql$/.test(f)).sort();
let database: TestDatabase;
let live: string;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("a database at server main (0173 applied) takes the card stack's migrations once", () => {
  it("main = up to 0171 and 0173; the next start applies 0172 and the stack's later files, in name order, once", async () => {
    expect(STACK[0]).toBe("0172_card_payments.sql");
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-main-0173-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(017[24-9]|01[8-9]\d|0[2-9]\d\d)_[^/]*\.sql$/.test(src) });
    const atMain = await migrate(database.pool, live);
    expect(atMain.slice(-2)).toEqual(["0171_pickup_lock.sql", "0173_airport_pickups.sql"]);
    expect(atMain).not.toContain("0172_card_payments.sql");
    expect(await migrate(database.pool)).toEqual(STACK);
    expect(await migrate(database.pool)).toEqual([]);
    const ran = (await database.pool.query(`SELECT count(*)::int AS n FROM schema_migrations WHERE name = '0173_airport_pickups.sql'`)).rows[0];
    expect(ran).toEqual({ n: 1 });
  });
});
