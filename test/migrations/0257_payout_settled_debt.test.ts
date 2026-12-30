import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * 0257_payout_settled_debt.sql may reach a database where a higher step has already run. The next start applies it,
 * once; it is one empty column (NULL: nothing settled against a debt, every payout before it).
 */
const LATE = "0257_payout_settled_debt.sql";
const HIGHER = "0299_a_higher_step.sql";
let database: TestDatabase;
let before: string;

beforeAll(async () => {
  database = await freshDatabase({ migrated: false });
  before = mkdtempSync(join(tmpdir(), "movera-before-0257-"));
  cpSync(MIGRATIONS_DIR, before, { recursive: true, filter: (src) => !src.endsWith(LATE) });
  writeFileSync(join(before, HIGHER), "SELECT 1;\n");
});
afterAll(async () => {
  rmSync(before, { recursive: true, force: true });
  await database.drop();
});

const column = async () => (await database.pool.query("SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'payouts' AND column_name = 'settled_debt_minor'")).rows;

describe("0257 on a database already at a higher step", () => {
  it("runs on the next start, once, and is one empty column", async () => {
    const first = await migrate(database.pool, before);
    expect(first.at(-1)).toBe(HIGHER);
    expect(first).not.toContain(LATE);
    expect(await column()).toEqual([]);
    cpSync(join(MIGRATIONS_DIR, LATE), join(before, LATE));
    expect(await migrate(database.pool, before)).toEqual([LATE]);
    expect(await column()).toEqual([{ data_type: "bigint", is_nullable: "YES", column_default: null }]);
    expect(await migrate(database.pool, before)).toEqual([]);
  });
});
