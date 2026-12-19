import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertRider } from "../support/seed.js";

/**
 * P1 step 6 (contract v0.18.226 cardPayments.walletAgreement): 0212 adds wallet_agreements. Merge-proof from the start
 * (Fable): the base is EVERYTHING below 0212 that exists (other branches' 0185+ included), and only 0212 is asserted.
 */
let database: TestDatabase | undefined;
let live: string | undefined;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("0212 on a database at everything below it", () => {
  it("adds wallet_agreements (one row per rider + wallet + version, kept checks), runs again as a no-op", async () => {
    expect(execFileSync("python3", ["tools/check_migrations.py", "migrations/0212_wallet_agreements.sql"], { encoding: "utf8" })).toContain("0 finding(s)");
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0212-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(021[2-9]|02[2-9]\d|0[3-9]\d\d)_[^/]*\.sql$/.test(src) });
    expect((await migrate(database.pool, live)).every((f) => f < "0212")).toBe(true);
    const q = (text: string, values: unknown[] = []) => database!.pool.query(text, values);
    expect((await migrate(database.pool)).filter((f) => f.startsWith("021") && f >= "0212")).toEqual(["0212_wallet_agreements.sql"]);
    const rider = { rider_id: await insertRider(database.db) };
    {
      const row = [rider.rider_id, "apple_pay", 1, "a".repeat(64), "sv"];
      await q(`INSERT INTO wallet_agreements (rider_id, wallet_type, text_version, text_hash, language, accepted_at, last_accepted_at) VALUES ($1, $2, $3, $4, $5, now(), now())`, row);
      await expect(q(`INSERT INTO wallet_agreements (rider_id, wallet_type, text_version, text_hash, language, accepted_at, last_accepted_at) VALUES ($1, $2, $3, $4, $5, now(), now())`, row)).rejects.toThrow();
      await expect(q(`INSERT INTO wallet_agreements (rider_id, wallet_type, text_version, text_hash, accepted_at, last_accepted_at) VALUES ($1, 'card', 1, $2, now(), now())`, [rider.rider_id, "a".repeat(64)])).rejects.toThrow();
    }
    for (const statement of splitSql(readFileSync(join(MIGRATIONS_DIR, "0212_wallet_agreements.sql"), "utf8"))) await q(statement);
    expect((await q(`SELECT count(*)::int AS n FROM wallet_agreements`)).rows).toEqual([{ n: 1 }]);
  });
});
