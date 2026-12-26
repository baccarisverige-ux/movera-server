import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * Batch 1 (contract 0.18.331): 0233_document_file_opened_index.sql reaches a database where 0232, 0245 and 0250 have already run
 * (release 3 and the right price at the end). The next start applies it, once, and nothing else of before; the rows that are there stay as they are.
 */
const LATE = "0233_document_file_opened_index.sql";
let database: TestDatabase;
let before: string;

beforeAll(async () => {
  database = await freshDatabase({ migrated: false });
  before = mkdtempSync(join(tmpdir(), "movera-before-0233-"));
  // The database before this batch: every step up to 0250 except 0233.
  cpSync(MIGRATIONS_DIR, before, { recursive: true, filter: (src) => { const step = /(\d{4}_[a-z0-9_]+\.sql)$/.exec(src)?.[1]; return !step || (step !== LATE && step < "0251"); } });
});
afterAll(async () => {
  rmSync(before, { recursive: true, force: true });
  await database.drop();
});

const index = async () =>
  (await database.pool.query("SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'admin_audit_document_file_idx'")).rows as { valid: boolean; def: string }[];

describe("0233 on a database already at 0250", () => {
  it("runs on the next start, once, and changes no row that is there", async () => {
    const first = await migrate(database.pool, before);
    expect(first.at(-1)).toBe("0250_old_contact_person.sql");
    expect(first).toContain("0232_complete_preview_price_key.sql");
    expect(first).toContain("0245_route_quote_line.sql");
    expect(first).not.toContain(LATE);
    expect(await index()).toEqual([]);
    // Audit lines from before the step: an opening saved without a version, and another action.
    await database.pool.query(`INSERT INTO admin_audit (admin_id, action, target_type, target_id, detail) VALUES
      ('adm_before', 'document.file', 'document', 'doc_before', '{"type":"driving_licence"}'), ('adm_before', 'document.review', 'document', 'doc_before', '{}')`);
    const rows = async () => (await database.pool.query("SELECT * FROM admin_audit ORDER BY audit_id")).rows;
    const old = await rows();
    expect(old.length).toBeGreaterThanOrEqual(2);

    const second = await migrate(database.pool);
    expect(second[0]).toBe(LATE);
    expect(second.slice(1).every((name) => name > "0250_~")).toBe(true);
    const made = await index();
    expect(made).toHaveLength(1);
    expect(made[0]!.valid).toBe(true);
    expect(made[0]!.def).toContain("(target_id, admin_id, at DESC, audit_id DESC) WHERE (action = 'document.file'::text)");
    expect(await rows()).toEqual(old);

    expect(await migrate(database.pool)).toEqual([]);
  });
});
