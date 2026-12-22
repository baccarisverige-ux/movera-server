import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertRider, insertTrip } from "../support/seed.js";

/**
 * Fable security C1 (2026-12-15): migration 0176 on a database at 0175. It only widens refunds.destination to take card:
 * old refunds keep every value, card is accepted, any other value is still refused, and the file runs again as a no-op.
 * Rule 46: a no-transaction file, the CHECK added NOT VALID before its VALIDATE; the repo's checker finds nothing.
 */
let database: TestDatabase;
let live: string;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("0176_refund_destination_card on a database at 0175", () => {
  it("widens the destination CHECK to card, keeps old rows, refuses other values, runs again as a no-op", async () => {
    const out = execFileSync("python3", ["tools/check_migrations.py", "migrations/0176_refund_destination_card.sql"], { encoding: "utf8" });
    expect(out).toContain("0 finding(s)");
    const text = readFileSync(join(MIGRATIONS_DIR, "0176_refund_destination_card.sql"), "utf8");
    expect(text.split("\n")[0]).toBe("-- movera: no-transaction");
    expect(text).toMatch(/ADD CONSTRAINT refunds_destination_check[^;]*NOT VALID;\s*ALTER TABLE refunds VALIDATE CONSTRAINT refunds_destination_check;/);

    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0175-refund-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(017[6-9]|01[8-9]\d|0[2-9]\d\d)_[^/]*\.sql$/.test(src) });
    expect((await migrate(database.pool, live)).at(-1)).toBe("0175_card_review_fixes.sql");
    const q = (sqlText: string, values: unknown[] = []) => database.pool.query(sqlText, values);
    const rider = await insertRider(database.db);
    const trip = await insertTrip(database.db, rider, { status: "completed" });
    const add = (id: string, destination: string | null) =>
      q(`INSERT INTO refunds (refund_id, trip_id, rider_id, currency, amount_minor, reason, status, destination, created_by, created_at) VALUES ($1, $2, $3, 'SEK', 100, 'r', 'done', $4, 'adm', now())`, [id, trip, rider, destination]);
    await add("rfd_wallet", "wallet");
    await add("rfd_null", null);
    await expect(add("rfd_card_before", "card")).rejects.toThrow(); // at 0175 card is refused
    const before = (await q(`SELECT * FROM refunds ORDER BY refund_id`)).rows;

    // Merge-proof (Fable rehearsal): later branches add 0185+; only this file's range is asserted.
    expect((await migrate(database.pool)).filter((f) => f < "0185")).toEqual(["0176_refund_destination_card.sql", "0177_card_transfer_refusals.sql", "0178_card_testing_limits.sql", "0179_bank_change_hold.sql", "0180_phone_change_tries.sql", "0181_admin_totp.sql", "0182_second_approval.sql", "0183_admin_audit_append_only.sql", "0184_refund_reason.sql"]);
    // 0184 (P1 step 5) adds reason_code (NULL), driver_share_minor (0) and driver_entry_id (NULL) to every row; the rest is as it was.
    const after = (await q(`SELECT * FROM refunds ORDER BY refund_id`)).rows as Array<Record<string, unknown>>;
    expect(after.map(({ reason_code: _r, driver_share_minor: _s, driver_entry_id: _e, card_tracked: _t, split_of: _o, ...rest }) => rest)).toEqual(before);
    expect(after.map((r) => [r["reason_code"], r["driver_share_minor"], r["driver_entry_id"]])).toEqual(before.map(() => [null, "0", null]));
    await add("rfd_card", "card");
    await expect(add("rfd_other", "cash")).rejects.toThrow();

    expect(await migrate(database.pool)).toEqual([]);
    for (const statement of splitSql(text)) await q(statement);
    expect((await q(`SELECT refund_id, destination FROM refunds ORDER BY refund_id`)).rows).toEqual([
      { refund_id: "rfd_card", destination: "card" },
      { refund_id: "rfd_null", destination: null },
      { refund_id: "rfd_wallet", destination: "wallet" },
    ]);
  });
});
