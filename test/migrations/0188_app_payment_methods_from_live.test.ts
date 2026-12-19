import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, NO_TRANSACTION_MARKER, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertTrip } from "../support/seed.js";

/**
 * Fable fix (merge supervisor find, 2026-12-17): 0188 widens trips_payment_method_check on the LIVE trips table, so it is
 * a no-transaction file (Rule 46): DROP and ADD … NOT VALID take their short lock under lock_timeout and commit at once,
 * and VALIDATE then scans trips without blocking reads or writes. A start that stopped half-way runs the whole file
 * again: every statement is safe twice. Fails before the fix: the file did not start with the marker (one transaction,
 * so the ACCESS EXCLUSIVE lock of DROP was held for the whole VALIDATE scan).
 */
const FILE = "0188_app_payment_methods.sql";
const sql = readFileSync(join(MIGRATIONS_DIR, FILE), "utf8");
const statements = splitSql(sql);
const EIGHT = ["card", "apple_pay", "google_pay", "cash", "wallet", "klarna", "revolut_pay", "link"];

const dbs: TestDatabase[] = [];
const dirs: string[] = [];
afterAll(async () => {
  for (const db of dbs) await db.drop();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A database at 0177 (the migrations before 0188), with one live trip. */
async function atLive(): Promise<TestDatabase> {
  const database = await freshDatabase({ migrated: false });
  dbs.push(database);
  const live = mkdtempSync(join(tmpdir(), "movera-live-0177-app-methods-"));
  dirs.push(live);
  cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(018[8-9]|019\d|0[2-9]\d\d)_[^/]*\.sql$/.test(src) });
  // Merge with main (v0.18.229): main's 0178-0186 sit below 0188, so "live" ends at main's last file before 0188.
  expect((await migrate(database.pool, live)).at(-1)).toBe("0186_ride_invoices.sql");
  await database.pool.query(`INSERT INTO riders (rider_id, phone) VALUES ('rdr_live_app', '+46730000288')`);
  await insertTrip(database.db, "rdr_live_app", { tripId: "trp_live_app", status: "completed" });
  return database;
}

async function constraintOf(database: TestDatabase): Promise<{ def: string; valid: boolean }[]> {
  return (await database.pool.query<{ def: string; valid: boolean }>(`SELECT pg_get_constraintdef(oid) AS def, convalidated AS valid FROM pg_constraint WHERE conname = 'trips_payment_method_check'`)).rows;
}

function expectEight(rows: { def: string; valid: boolean }[]) {
  expect(rows).toHaveLength(1);
  expect(rows[0]!.valid).toBe(true);
  for (const value of EIGHT) expect(rows[0]!.def).toContain(`'${value}'`);
}

describe("0188_app_payment_methods: no-transaction, safe to run twice", () => {
  it("(a) the runner runs it statement by statement: first line is the marker; the checker finds nothing", () => {
    expect(sql.split("\n")[0]).toBe(NO_TRANSACTION_MARKER);
    expect(execFileSync("python3", ["tools/check_migrations.py", `migrations/${FILE}`], { encoding: "utf8" })).toContain("0 finding(s)");
    expect(statements).toHaveLength(3);
    expect(statements[0]).toMatch(/DROP CONSTRAINT IF EXISTS trips_payment_method_check/);
    expect(statements[1]).toMatch(/ADD CONSTRAINT trips_payment_method_check[\s\S]*NOT VALID/);
    expect(statements[2]).toMatch(/VALIDATE CONSTRAINT trips_payment_method_check/);
  });

  it("(b) half done (dropped, not yet added) → the next start applies it: one VALID 8-value check", async () => {
    const database = await atLive();
    await database.pool.query(statements[0]!);
    expect(await constraintOf(database)).toEqual([]);
    expect((await migrate(database.pool)).filter((f) => f < "0189")).toEqual([FILE]); // merge-proof: later stack files (0195+) join the same start
    expectEight(await constraintOf(database));
    expect(await migrate(database.pool)).toEqual([]);
  });

  it("(b) half done (added NOT VALID, not yet validated) → the next start applies it: one VALID 8-value check", async () => {
    const database = await atLive();
    await database.pool.query(statements[0]!);
    await database.pool.query(statements[1]!);
    expect((await constraintOf(database))[0]?.valid).toBe(false);
    expect((await migrate(database.pool)).filter((f) => f < "0189")).toEqual([FILE]); // merge-proof: later stack files (0195+) join the same start
    expectEight(await constraintOf(database));
    // Every statement once more (a third start): still fine.
    for (const statement of statements) await database.pool.query(statement);
    expectEight(await constraintOf(database));
  });

  it("(c) after it: a trip may be klarna / revolut_pay / link; swish is refused; the live trip is unchanged", async () => {
    const database = await atLive();
    const before = (await database.pool.query(`SELECT payment_method FROM trips WHERE trip_id = 'trp_live_app'`)).rows;
    expect((await migrate(database.pool)).filter((f) => f < "0189")).toEqual([FILE]); // merge-proof: later stack files (0195+) join the same start
    expect((await database.pool.query(`SELECT payment_method FROM trips WHERE trip_id = 'trp_live_app'`)).rows).toEqual(before);
    for (const method of ["klarna", "revolut_pay", "link", "card"]) {
      await database.pool.query(`UPDATE trips SET payment_method = $1 WHERE trip_id = 'trp_live_app'`, [method]);
    }
    await expect(database.pool.query(`UPDATE trips SET payment_method = 'swish' WHERE trip_id = 'trp_live_app'`)).rejects.toThrow(/trips_payment_method_check/);
  });
});
