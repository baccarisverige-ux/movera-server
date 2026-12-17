import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * Fable security H1 (2026-12-15): migration 0177 on a database at 0176. It only adds card_ops.refusals (nullable): old
 * op rows keep every value and read null (never refused); the file runs again as a no-op. Rule 46: the checker finds nothing.
 */
let database: TestDatabase;
let live: string;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("0177_card_transfer_refusals on a database at 0176", () => {
  it("adds card_ops.refusals, keeps old rows, runs again as a no-op", async () => {
    expect(execFileSync("python3", ["tools/check_migrations.py", "migrations/0177_card_transfer_refusals.sql"], { encoding: "utf8" })).toContain("0 finding(s)");
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0176-refusals-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(017[7-9]|01[8-9]\d|0[2-9]\d\d)_[^/]*\.sql$/.test(src) });
    expect((await migrate(database.pool, live)).at(-1)).toBe("0176_refund_destination_card.sql");
    const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
    await q(`INSERT INTO card_ops (op_key, kind, ref_id, status, payload, created_at) VALUES ('card_payout:pyt_old', 'transfer', 'pyt_old', 'pending', '{"amount":100}', now())`);
    const before = (await q(`SELECT * FROM card_ops`)).rows;
    // Merge-proof (Fable rehearsal): later branches add 0185+; only this file's range is asserted.
    expect((await migrate(database.pool)).filter((f) => f < "0185")).toEqual(["0177_card_transfer_refusals.sql", "0178_card_testing_limits.sql", "0179_bank_change_hold.sql", "0180_phone_change_tries.sql", "0181_admin_totp.sql", "0182_second_approval.sql", "0183_admin_audit_append_only.sql", "0184_refund_reason.sql"]);
    expect((await q(`SELECT * FROM card_ops`)).rows).toEqual(before.map((r) => ({ ...r, refusals: null })));
    expect(await migrate(database.pool)).toEqual([]);
    for (const statement of splitSql(readFileSync(join(MIGRATIONS_DIR, "0177_card_transfer_refusals.sql"), "utf8"))) await q(statement);
    expect((await q(`SELECT refusals FROM card_ops`)).rows).toEqual([{ refusals: null }]);
  });
});
