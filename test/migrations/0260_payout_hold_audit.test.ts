import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * 0260_payout_hold_audit.sql builds its index CONCURRENTLY. Stopped halfway, such a build leaves an INVALID index with the
 * same name behind and the step is not recorded; the next start must then build it whole by itself, without a hand.
 */
const NEW = "0260_payout_hold_audit.sql";
let database: TestDatabase;
let before: string;
const q = async (sql: string) => (await database.pool.query(sql)).rows;
const index = () => q("SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i WHERE i.indexrelid = to_regclass('admin_audit_payout_hold')");

beforeAll(async () => {
  database = await freshDatabase({ migrated: false });
  before = mkdtempSync(join(tmpdir(), "movera-before-0260-"));
  cpSync(MIGRATIONS_DIR, before, { recursive: true, filter: (src) => !src.endsWith(NEW) });
});
afterAll(async () => {
  rmSync(before, { recursive: true, force: true });
  await database.drop();
});

it("a build that was stopped halfway is repaired by the next start alone, and the audit lines stay", async () => {
  await migrate(database.pool, before);
  await q("INSERT INTO admin_audit (action, target_type, target_id) VALUES ('payout.hold', 'driver', 'drv_1'), ('payout.hold', 'driver', 'drv_1'), ('driver.read', 'driver', 'drv_1')");
  // The same name, a build that fails on the double line: PostgreSQL keeps it, marked INVALID.
  await expect(database.pool.query("CREATE UNIQUE INDEX CONCURRENTLY admin_audit_payout_hold ON admin_audit (target_id)")).rejects.toThrow(/could not create unique index/);
  expect(await index()).toMatchObject([{ valid: false }]);

  expect(await migrate(database.pool)).toEqual([NEW]);
  expect(await index()).toEqual([{ valid: true, def: "CREATE INDEX admin_audit_payout_hold ON public.admin_audit USING btree (target_id, at) WHERE (action = 'payout.hold'::text)" }]);
  expect(await q("SELECT count(*)::int AS n FROM admin_audit")).toEqual([{ n: 3 }]);
  expect(await migrate(database.pool)).toEqual([]);
});
