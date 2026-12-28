import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * The language job (step 0254) leaves before the bank. So 0253_bank_reviews.sql, and on a server that never had the typed
 * bank also 0249_driver_bank_details.sql, reach a database where 0254 has already run. The next start applies them once,
 * in their order; nothing that is there changes, no bank becomes approved, and 0254's columns stay as they are.
 */
const LANGUAGE = "0254_app_language.sql";
const TYPED = "0249_driver_bank_details.sql";
const REVIEWS = "0253_bank_reviews.sql";
let database: TestDatabase;
let before: string;
beforeEach(async () => {
  database = await freshDatabase({ migrated: false });
  before = mkdtempSync(join(tmpdir(), "movera-before-0253-"));
});
afterEach(async () => {
  rmSync(before, { recursive: true, force: true });
  await database.drop();
});
const q = (text: string) => database.pool.query(text);
const without = (late: string[]) =>
  cpSync(MIGRATIONS_DIR, before, { recursive: true, filter: (src) => { const step = /(\d{4}_[a-z0-9_]+\.sql)$/.exec(src)?.[1]; return !step || !late.includes(step); } });
const driver = async () => (await q("SELECT * FROM drivers WHERE driver_id = 'drv_before'")).rows[0];
const reviews = async () => (await q("SELECT count(*)::int AS n FROM driver_bank_reviews")).rows[0].n as number;

describe("the bank's steps on a database where 0254 has run", () => {
  it("0253 runs on the next start, once; a typed bank that is there keeps its numbers and is not approved", async () => {
    without([REVIEWS]);
    const first = await migrate(database.pool, before);
    expect(first).toContain(LANGUAGE);
    expect(first).toContain(TYPED);
    expect(first).not.toContain(REVIEWS);
    await q("INSERT INTO drivers (driver_id, first_name, last_name, phone, zone_ids, language, app_language) VALUES ('drv_before', 'Test', 'Driver', '+46700000001', '{stockholm}', 'sv', 'fr')");
    const history = (await q("INSERT INTO driver_bank_details_history (driver_id, kind, country, last4, changed_at, key_id, iv, tag, ciphertext) VALUES ('drv_before', 'iban', 'SE', '0000', '2026-12-20T10:00:00Z', 'k1', '\\x00', '\\x00', '\\x00') RETURNING history_id")).rows[0].history_id as string;
    await q(`INSERT INTO driver_bank_details (driver_id, history_id, kind, country, last4, changed_at, key_id, iv, tag, ciphertext) VALUES ('drv_before', ${history}, 'iban', 'SE', '0000', '2026-12-20T10:00:00Z', 'k1', '\\x00', '\\x00', '\\x00')`);
    const old = await driver();
    const bank = (await q("SELECT * FROM driver_bank_details")).rows[0];

    expect(await migrate(database.pool)).toEqual([REVIEWS]);
    expect(await driver()).toEqual(old);
    expect(old).toMatchObject({ language: "sv", app_language: "fr" });
    const after = (await q("SELECT * FROM driver_bank_details")).rows[0];
    expect(after).toEqual({ ...bank, bank_id: `bnk_${history}`, saved_at: bank.changed_at });
    expect(await reviews()).toBe(0);
    expect(await migrate(database.pool)).toEqual([]);
  });

  it("0249 and 0253 run on the next start, once, in their order; a driver that is there has no bank and no decision", async () => {
    without([TYPED, REVIEWS]);
    const first = await migrate(database.pool, before);
    expect(first).toContain(LANGUAGE);
    expect(first).not.toContain(TYPED);
    expect(first).not.toContain(REVIEWS);
    await q("INSERT INTO drivers (driver_id, first_name, last_name, phone, zone_ids, language, app_language) VALUES ('drv_before', 'Test', 'Driver', '+46700000001', '{stockholm}', 'en', 'sv')");
    const old = await driver();

    expect(await migrate(database.pool)).toEqual([TYPED, REVIEWS]);
    expect(await driver()).toEqual(old);
    expect((await q("SELECT count(*)::int AS n FROM driver_bank_details")).rows[0].n).toBe(0);
    expect(await reviews()).toBe(0);
    expect(await migrate(database.pool)).toEqual([]);
  });
});
