import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * v0.18.228 (contract.json#debtWallet.creditPaysDebt, P3 step 3): migration 0199 on a database at 0198. The wallet
 * ledger's kind CHECK is only widened with card_debt_paid: old rows keep every value, every old kind stays allowed,
 * an unknown kind is still refused, and the file runs again as a no-op. Rule 46: the checker finds nothing.
 */
let database: TestDatabase;
let live: string;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("0199_wallet_card_debt_paid on a database at 0198", () => {
  it("widens wallet_entries.kind with card_debt_paid, keeps old rows, runs again as a no-op", async () => {
    expect(execFileSync("python3", ["tools/check_migrations.py", "migrations/0199_wallet_card_debt_paid.sql"], { encoding: "utf8" })).toContain("0 finding(s)");
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0198-wallet-kind-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(0199|02\d\d|0[3-9]\d\d)_[^/]*\.sql$/.test(src) });
    expect((await migrate(database.pool, live)).at(-1)).toBe("0198_card_debt_wallet.sql");
    const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
    await q(`INSERT INTO riders (rider_id, phone) VALUES ('rdr_live_kind', '+46701740635')`);
    const entry = (id: string, kind: string) => q(`INSERT INTO wallet_entries (entry_id, rider_id, kind, currency, amount_minor, trip_id, at) VALUES ($1, 'rdr_live_kind', $2, 'SEK', -100, null, now())`, [id, kind]);
    await entry("wlt_old_fee", "fee");
    await expect(entry("wlt_new_early", "card_debt_paid")).rejects.toThrow();
    const before = (await q(`SELECT * FROM wallet_entries`)).rows;
    // Merge-proof (P1's filter, Fable rehearsal 3 Stage C): main also adds 0210+; only this file's own migration is asserted.
    expect((await migrate(database.pool)).filter((f) => f.startsWith("0199_"))).toEqual(["0199_wallet_card_debt_paid.sql"]);
    expect((await q(`SELECT * FROM wallet_entries`)).rows).toEqual(before);
    for (const kind of ["topup", "charge", "refund", "payout", "adjustment", "fee", "debt_paid", "card_debt_paid"]) await entry(`wlt_${kind}`, kind);
    await expect(entry("wlt_nonsense", "nonsense")).rejects.toThrow();
    expect(await migrate(database.pool)).toEqual([]);
    for (const statement of splitSql(readFileSync(join(MIGRATIONS_DIR, "0199_wallet_card_debt_paid.sql"), "utf8"))) await q(statement);
    expect((await q(`SELECT count(*)::int AS n FROM wallet_entries`)).rows).toEqual([{ n: 9 }]);
  });
});
