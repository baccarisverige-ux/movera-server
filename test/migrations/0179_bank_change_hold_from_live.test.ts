import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * Fable fix plan step 12 (contract v0.18.226 payoutHold.bankChange): migration 0179 on a database at 0178. Four new
 * tables only; drivers (and their manual payout_hold_*) unchanged; the file runs again as a no-op. Rule 46: 0 findings.
 */
let database: TestDatabase;
let live: string;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("0179_bank_change_hold on a database at 0178", () => {
  it("adds the four tables, keeps drivers' manual holds, runs again as a no-op; the checks hold", async () => {
    expect(execFileSync("python3", ["tools/check_migrations.py", "migrations/0179_bank_change_hold.sql"], { encoding: "utf8" })).toContain("0 finding(s)");
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0178-bank-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(0179|018\d|019\d|0[2-9]\d\d)_[^/]*\.sql$/.test(src) });
    expect((await migrate(database.pool, live)).at(-1)).toBe("0178_card_testing_limits.sql");
    const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
    const before = (await q(`SELECT driver_id, payout_hold_at FROM drivers ORDER BY driver_id`)).rows;
    expect((await migrate(database.pool)).at(0)).toBe("0179_bank_change_hold.sql");
    expect((await q(`SELECT driver_id, payout_hold_at FROM drivers ORDER BY driver_id`)).rows).toEqual(before);
    await q(`INSERT INTO driver_bank_holds (driver_id, since, until, event_id, currency, new_last4) VALUES ('drv_1', now(), now() + interval '72 hours', 'evt_1', 'SEK', '1234')`);
    await expect(q(`INSERT INTO driver_bank_holds (driver_id, since, until, event_id, currency, new_last4) VALUES ('drv_1', now(), now(), 'evt_1', 'SEK', '1234')`)).rejects.toThrow();
    await expect(q(`INSERT INTO bank_change_settings (id, hours, updated_at) VALUES (1, 169, now())`)).rejects.toThrow();
    await expect(q(`INSERT INTO bank_change_notices (hold_id, driver_id, channel, to_address, text, created_at) VALUES (999999, 'drv_1', 'sms', 'x', 'y', now())`)).rejects.toThrow();
    for (const statement of splitSql(readFileSync(join(MIGRATIONS_DIR, "0179_bank_change_hold.sql"), "utf8"))) await q(statement);
    expect((await q(`SELECT count(*)::int AS n FROM driver_bank_holds`)).rows).toEqual([{ n: 1 }]);
  });
});
