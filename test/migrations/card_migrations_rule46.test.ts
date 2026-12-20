import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Fable final review (Rule 46): the card migrations never lock a live table. 0172 builds its two indexes on trips
 * CONCURRENTLY (no-transaction file); the repo's own checker (tools/check_migrations.py) finds nothing in 0172 and 0175.
 * 0172 / 0175 were never applied anywhere (main and the test server, which deploys main, stop at 0170).
 */
describe("card migrations follow Rule 46", () => {
  it("check_migrations.py passes 0172 and 0175; 0172 is no-transaction with CONCURRENTLY indexes on trips", () => {
    const out = execFileSync("python3", ["tools/check_migrations.py", "migrations/0172_card_payments.sql", "migrations/0175_card_review_fixes.sql"], { encoding: "utf8" });
    expect(out).toContain("0 finding(s)");
    const sql = readFileSync("migrations/0172_card_payments.sql", "utf8");
    expect(sql.split("\n")[0]).toBe("-- movera: no-transaction");
    expect(sql).toMatch(/CREATE INDEX CONCURRENTLY IF NOT EXISTS trips_card_held ON trips/);
    expect(sql).toMatch(/CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS trips_payment_intent_once ON trips/);
    // Fable re-review: 0175 is no-transaction too, so the trips CHECK is committed NOT VALID before its VALIDATE scan.
    const s175 = readFileSync("migrations/0175_card_review_fixes.sql", "utf8");
    expect(s175.split("\n")[0]).toBe("-- movera: no-transaction");
    expect(s175).toMatch(/ADD CONSTRAINT trips_ride_profile_check[^;]*NOT VALID;\s*ALTER TABLE trips VALIDATE CONSTRAINT trips_ride_profile_check;/);
    // Fable fix (merge supervisor, 2026-12-17): 0188 widens the trips CHECK, so it is no-transaction too (NOT VALID, then VALIDATE).
    const s188 = readFileSync("migrations/0188_app_payment_methods.sql", "utf8");
    expect(s188.split("\n")[0]).toBe("-- movera: no-transaction");
    expect(s188).toMatch(/ADD CONSTRAINT trips_payment_method_check[^;]*NOT VALID;\s*ALTER TABLE trips VALIDATE CONSTRAINT trips_payment_method_check;/);
  });
});
