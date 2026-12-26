import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * 0251_support_ai_first.sql reaches the live database, where 0250 (release 2) and after it 0245 (release 3) have already
 * run. The next start applies it, once, and nothing of before; a conversation that is there stays a person's, and
 * nothing of the AI is on.
 */
const NEW = "0251_support_ai_first.sql";
const STEP = /(\d{4}_[a-z0-9_]+\.sql)$/;
let database: TestDatabase;
let release2: string;
let release3: string;

const upTo = (name: string, keep: (step: string) => boolean): string => {
  const dir = mkdtempSync(join(tmpdir(), name));
  cpSync(MIGRATIONS_DIR, dir, { recursive: true, filter: (src) => { const step = STEP.exec(src)?.[1]; return !step || keep(step); } });
  return dir;
};
const q = async (sql: string) => (await database.pool.query(sql)).rows;

beforeAll(async () => {
  database = await freshDatabase({ migrated: false });
  release2 = upTo("movera-release2-", (step) => step < "0251" && !step.startsWith("0245_"));
  release3 = upTo("movera-release3-", (step) => step < "0251");
});
afterAll(async () => {
  for (const dir of [release2, release3]) rmSync(dir, { recursive: true, force: true });
  await database.drop();
});

describe("0251 on a database where 0250 and then 0245 have run", () => {
  it("runs on the next start, once; old conversations stay as they are and everything of the AI is off", async () => {
    expect((await migrate(database.pool, release2)).at(-1)).toBe("0250_old_contact_person.sql");
    expect(await migrate(database.pool, release3)).toEqual(["0245_route_quote_line.sql"]);
    await q("INSERT INTO riders (rider_id, phone) VALUES ('rdr_before', '+46701740601')");
    await q("INSERT INTO support_tickets (ticket_id, opened_by, rider_id, category, subject, status, created_at, updated_at, last_message_at) VALUES ('tkt_before', 'rider', 'rdr_before', 'help', 'Hello', 'open', now(), now(), now())");
    const ticket = async () => (await q("SELECT * FROM support_tickets WHERE ticket_id = 'tkt_before'"))[0];
    const old = await ticket();

    const next = await migrate(database.pool);
    expect(next[0]).toBe(NEW);
    expect(next.slice(1).every((name) => name > "0251_~")).toBe(true);
    expect(await ticket()).toEqual({ ...old, ai_state: null, ai_since: null, ai_danger: false, handed_at: null, handed_reason: null });
    expect(await q("SELECT (SELECT count(*)::int FROM support_ai_settings) AS settings, (SELECT count(*)::int FROM support_ai_testers) AS testers, (SELECT count(*)::int FROM support_ai_calls) AS calls")).toEqual([{ settings: 0, testers: 0, calls: 0 }]);
    expect(await q("SELECT i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'support_tickets_ai_has'")).toEqual([{ valid: true }]);

    expect(await migrate(database.pool)).toEqual([]);
  });
});
