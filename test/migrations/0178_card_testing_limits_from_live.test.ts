import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * Fable security H2 / fix plan step 4 (contract v0.18.226 cardTestingLimits): migration 0178 on a database at 0177 (prod
 * today). Three new tables only; nothing existing changes; the file runs again as a no-op. Rule 46: the checker finds nothing.
 */
let database: TestDatabase;
let live: string;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("0178_card_testing_limits on a database at 0177", () => {
  it("adds the three tables, keeps rider_cards rows, runs again as a no-op; the checks hold", async () => {
    expect(execFileSync("python3", ["tools/check_migrations.py", "migrations/0178_card_testing_limits.sql"], { encoding: "utf8" })).toContain("0 finding(s)");
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0177-limits-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(017[8-9]|01[8-9]\d|0[2-9]\d\d)_[^/]*\.sql$/.test(src) });
    expect((await migrate(database.pool, live)).at(-1)).toBe("0177_card_transfer_refusals.sql");
    const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
    const cardsBefore = (await q(`SELECT count(*)::int AS n FROM rider_cards`)).rows;
    expect((await migrate(database.pool)).at(0)).toBe("0178_card_testing_limits.sql");
    expect((await q(`SELECT count(*)::int AS n FROM rider_cards`)).rows).toEqual(cardsBefore);
    await q(`INSERT INTO card_attempt_failures (rider_id, at, source, event_id) VALUES ('rdr_1', now(), 'setup_failed', 'evt_1')`);
    // Once per Stripe event id and rider.
    await expect(q(`INSERT INTO card_attempt_failures (rider_id, at, source, event_id) VALUES ('rdr_1', now(), 'setup_failed', 'evt_1')`)).rejects.toThrow();
    await expect(q(`INSERT INTO card_attempt_failures (rider_id, at, source) VALUES ('rdr_1', now(), 'card number 4242')`)).rejects.toThrow();
    await expect(q(`INSERT INTO card_limit_settings (id, per_hour, per_day, block_hours, updated_at) VALUES (1, 0, 10, 24, now())`)).rejects.toThrow();
    await expect(q(`INSERT INTO card_limit_settings (id, per_hour, per_day, block_hours, updated_at) VALUES (2, 3, 10, 24, now())`)).rejects.toThrow();
    for (const statement of splitSql(readFileSync(join(MIGRATIONS_DIR, "0178_card_testing_limits.sql"), "utf8"))) await q(statement);
    expect((await q(`SELECT count(*)::int AS n FROM card_attempt_failures`)).rows).toEqual([{ n: 1 }]);
  });
});
