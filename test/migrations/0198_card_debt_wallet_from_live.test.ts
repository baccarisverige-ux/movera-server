import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertTrip } from "../support/seed.js";

/**
 * v0.18.228 (contract.json#debtWallet, P3 step 2): migration 0198 on a database at 0177 (the live server after the
 * payment release). Old card debts keep every value and read null in the new columns; the status CHECK now also allows
 * disputed (old values stay allowed, nonsense is refused); rider_card_debt_tries is new and empty, one row per (debt, n)
 * and per outbox key; a further start applies nothing and the file run again is a no-op. Rule 46: the checker finds nothing.
 */
let database: TestDatabase;
let live: string;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("0198_card_debt_wallet on a database at 0177", () => {
  it("adds the try columns and table, widens the status CHECK, keeps old rows, runs again as a no-op", async () => {
    expect(execFileSync("python3", ["tools/check_migrations.py", "migrations/0198_card_debt_wallet.sql"], { encoding: "utf8" })).toContain("0 finding(s)");
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0177-debt-wallet-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(017[8-9]|01[8-9]\d|0[2-9]\d\d)_[^/]*\.sql$/.test(src) });
    expect((await migrate(database.pool, live)).at(-1)).toBe("0177_card_transfer_refusals.sql");
    const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
    await q(`INSERT INTO riders (rider_id, phone) VALUES ('rdr_live_debt', '+46701740634')`);
    await insertTrip(database.db, "rdr_live_debt", { tripId: "trp_live_debt", status: "completed" });
    await q(`INSERT INTO rider_card_debts (debt_id, rider_id, trip_id, currency, amount_minor, payment_method_id, retries, next_retry_at, status, created_at)
             VALUES ('cdb_live', 'rdr_live_debt', 'trp_live_debt', 'SEK', 500, 'pm_live', 1, now(), 'open', now())`);
    const before = (await q(`SELECT * FROM rider_card_debts`)).rows;

    // Merge-proof (P1's filter, Fable rehearsal 3 Stage C): main also adds 0178-0186 and 0210+; only this file's own migrations are asserted.
    expect((await migrate(database.pool)).filter((f) => f.startsWith("0198_") || f.startsWith("0199_"))).toEqual(["0198_card_debt_wallet.sql", "0199_wallet_card_debt_paid.sql"]);
    expect((await q(`SELECT * FROM rider_card_debts`)).rows).toEqual(before.map((r) => ({ ...r, last_try_at: null, stop_reason: null, last_decline_code: null, disputed_reason: null, disputed_at: null, disputed_by: null, written_off_at: null, written_off_by: null })));
    expect((await q(`SELECT count(*)::int AS n FROM rider_card_debt_tries`)).rows).toEqual([{ n: 0 }]);
    await q(`UPDATE rider_card_debts SET status = 'disputed' WHERE debt_id = 'cdb_live'`);
    await expect(q(`UPDATE rider_card_debts SET status = 'nonsense' WHERE debt_id = 'cdb_live'`)).rejects.toThrow();
    const row = (n: number, key: string) => q(`INSERT INTO rider_card_debt_tries (debt_id, n, kind, payment_method_id, off_session, result, decline_code, advice_code, op_key, at) VALUES ('cdb_live', $1, 'daily', 'pm_live', true, 'declined', 'insufficient_funds', null, $2, now())`, [n, key]);
    await row(1, "card_debt:cdb_live:1");
    await expect(row(1, "card_debt:cdb_live:1b")).rejects.toThrow();
    await expect(row(2, "card_debt:cdb_live:1")).rejects.toThrow();
    await expect(q(`INSERT INTO rider_card_debt_tries (debt_id, n, kind, off_session, result, op_key, at) VALUES ('cdb_live', 3, 'weekly', true, 'declined', 'k3', now())`)).rejects.toThrow();
    await expect(q(`INSERT INTO rider_card_debt_tries (debt_id, n, kind, off_session, result, op_key, at) VALUES ('cdb_nope', 1, 'daily', true, 'declined', 'k4', now())`)).rejects.toThrow();

    expect(await migrate(database.pool)).toEqual([]);
    for (const statement of splitSql(readFileSync(join(MIGRATIONS_DIR, "0198_card_debt_wallet.sql"), "utf8"))) await q(statement);
    expect((await q(`SELECT count(*)::int AS n FROM rider_card_debt_tries`)).rows).toEqual([{ n: 1 }]);
    expect((await q(`SELECT status FROM rider_card_debts`)).rows).toEqual([{ status: "disputed" }]);
  });
});
