import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/** Migration 0254: four empty columns; it runs on a server that has 0250, and also after the steps 0251 to 0253 of other work. */
const FILE = "0254_app_language.sql";
let database: TestDatabase;
let dir: string;
beforeEach(async () => {
  database = await freshDatabase({ migrated: false });
  dir = mkdtempSync(join(tmpdir(), "movera-0254-"));
  cpSync(MIGRATIONS_DIR, dir, { recursive: true });
});
afterEach(async () => {
  rmSync(dir, { recursive: true, force: true });
  await database.drop();
});
const q = (text: string) => database.pool.query(text);
const columns = async () => (await q("SELECT table_name || '.' || column_name AS c FROM information_schema.columns WHERE column_name IN ('app_language', 'card_consent_shown', 'wallet_agreement_shown') ORDER BY 1")).rows.map((r) => r.c);

it.each([["after 0250", []], ["after 0253", ["0251_probe.sql", "0252_probe.sql", "0253_probe.sql"]]])("0254 %s: people stay as they are; it runs again safely; the undo works", async (_n, before) => {
  const text = readFileSync(join(MIGRATIONS_DIR, FILE), "utf8");
  rmSync(join(dir, FILE));
  for (const name of before) writeFileSync(join(dir, name), `CREATE TABLE IF NOT EXISTS probe_${name.slice(0, 4)} (x integer);\n\n-- undo:\n-- DROP TABLE IF EXISTS probe_${name.slice(0, 4)};\n`);
  await migrate(database.pool, dir);
  await q("INSERT INTO riders (rider_id, phone, language) VALUES ('rdr_1', '+46701740611', 'sv')");
  writeFileSync(join(dir, FILE), text);
  expect(await migrate(database.pool, dir)).toEqual([FILE]);
  for (const statement of splitSql(text)) await q(statement);
  expect((await q("SELECT language, app_language, card_consent_shown, wallet_agreement_shown FROM riders")).rows).toEqual([{ language: "sv", app_language: null, card_consent_shown: null, wallet_agreement_shown: null }]);
  expect(await columns()).toEqual(["drivers.app_language", "riders.app_language", "riders.card_consent_shown", "riders.wallet_agreement_shown"]);
  const undo = text.slice(text.indexOf("-- undo:")).split("\n").slice(1).map((line) => line.replace(/^-- ?/, "")).join("\n");
  for (const statement of splitSql(undo)) await q(statement);
  expect([await columns(), (await q("SELECT language FROM riders")).rows]).toEqual([[], [{ language: "sv" }]]);
});
