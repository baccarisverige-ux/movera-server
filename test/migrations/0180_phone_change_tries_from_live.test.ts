import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * P1 step 2d: migration 0180 on a database at 0179. One nullable column on otp_sessions (existing codes stay as they
 * were, change_subject NULL = a sign-in code) and a partial index built CONCURRENTLY; runs again as a no-op. Rule 46.
 */
let database: TestDatabase;
let live: string;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("0180_phone_change_tries on a database at 0179", () => {
  it("adds otp_sessions.change_subject (null on existing rows) and its index; runs again as a no-op; the checks hold", async () => {
    expect(execFileSync("python3", ["tools/check_migrations.py", "migrations/0180_phone_change_tries.sql"], { encoding: "utf8" })).toContain("0 finding(s)");
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0179-tries-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(018\d|019\d|0[2-9]\d\d)_[^/]*\.sql$/.test(src) });
    expect((await migrate(database.pool, live)).at(-1)).toBe("0179_bank_change_hold.sql");
    const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
    await q(`INSERT INTO otp_sessions (session_id, phone, app, code_sha256, is_test, max_attempts, expires_at, created_at) VALUES ('otp_old', '+46701740676', 'rider', 'x', false, 5, now(), now())`);
    expect((await migrate(database.pool)).at(0)).toBe("0180_phone_change_tries.sql");
    expect((await q(`SELECT session_id, change_subject FROM otp_sessions`)).rows).toEqual([{ session_id: "otp_old", change_subject: null }]);
    expect((await q(`SELECT indexdef FROM pg_indexes WHERE indexname = 'otp_sessions_change_subject'`)).rows[0]?.indexdef).toMatch(/WHERE \(change_subject IS NOT NULL\)/);
    for (const statement of splitSql(readFileSync(join(MIGRATIONS_DIR, "0180_phone_change_tries.sql"), "utf8"))) await q(statement);
    expect((await q(`SELECT count(*)::int AS n FROM otp_sessions`)).rows).toEqual([{ n: 1 }]);
  });
});
