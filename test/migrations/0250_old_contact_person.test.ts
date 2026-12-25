import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/** Migration 0250: the message to an old number or e-mail says whose it is; older rows are matched by the bell notice. */
const FILE = "0250_old_contact_person.sql";
let database: TestDatabase;
let dir: string;
beforeAll(async () => {
  database = await freshDatabase({ migrated: false });
  dir = mkdtempSync(join(tmpdir(), "movera-0250-"));
  cpSync(MIGRATIONS_DIR, dir, { recursive: true });
});
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await database.drop();
});

const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 10, minute));
const notice = (to: string, kind: string, when: Date) => q("INSERT INTO outbound_notices (channel, to_address, kind, language, status, created_at) VALUES ($1, $2, $3, 'sv', 'pending_provider', $4)", [kind === "phone_changed" ? "sms" : "email", to, kind, when]);
const bell = (id: string, audience: string, subject: string, kind: string, when: Date) => q("INSERT INTO notifications (notification_id, audience, subject_id, kind, title, body, created_at) VALUES ($1, $2, $3, $4, 't', 'b', $5)", [id, audience, subject, kind, when]);
const people = async () => (await q("SELECT to_address, actor, subject_id FROM outbound_notices ORDER BY notice_id")).rows.map((r) => [r.to_address, r.actor, r.subject_id]);

it("0250: older rows get their person where exactly one matches; no row is lost; it runs again safely; the undo works", async () => {
  const text = readFileSync(join(MIGRATIONS_DIR, FILE), "utf8");
  rmSync(join(dir, FILE));
  await migrate(database.pool, dir);
  await notice("+46701740611", "phone_changed", at(1));
  await bell("n1", "rider", "rdr_1", "phone_changed", at(1));
  await notice("old@example.se", "email_changed", at(2));
  await bell("n2", "driver", "drv_2", "email_changed", at(2));
  // Same time, another kind: no match. Two people at the same time: left alone. No bell notice at all: left alone.
  await notice("kind@example.se", "email_changed", at(3));
  await bell("n3", "rider", "rdr_3", "phone_changed", at(3));
  await notice("+46701740612", "phone_changed", at(4));
  await bell("n4", "rider", "rdr_4", "phone_changed", at(4));
  await bell("n5", "driver", "drv_4", "phone_changed", at(4));
  await notice("none@example.se", "email_changed", at(5));

  writeFileSync(join(dir, FILE), text);
  expect(await migrate(database.pool, dir)).toEqual([FILE]);
  const filled = [["+46701740611", "rider", "rdr_1"], ["old@example.se", "driver", "drv_2"], ["kind@example.se", null, null], ["+46701740612", null, null], ["none@example.se", null, null]];
  expect(await people()).toEqual(filled);
  // Not atomic (no transaction): the whole file can run again.
  for (const statement of splitSql(text)) await q(statement);
  expect(await people()).toEqual(filled);
  // A server copy of the version before writes a row without the new columns.
  await notice("+46701740613", "phone_changed", at(6));
  const index = await q("SELECT i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'outbound_notices_person'");
  expect(index.rows).toEqual([{ valid: true }]);

  const undo = text.slice(text.indexOf("-- undo:")).split("\n").slice(1).map((line) => line.replace(/^-- ?/, "")).join("\n");
  for (const statement of splitSql(undo)) await q(statement);
  const columns = await q("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'outbound_notices' AND column_name IN ('actor', 'subject_id')");
  expect([columns.rows[0].n, (await q("SELECT count(*)::int AS n FROM outbound_notices")).rows[0].n]).toEqual([0, 6]);
});
