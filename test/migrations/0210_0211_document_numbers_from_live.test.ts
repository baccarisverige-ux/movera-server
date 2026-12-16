import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * v0.18.226 (contract.json#documentNumbers, P1d): migrations 0210 and 0211 on a database at today's main (0177). They
 * only add three nullable fleet columns and two new tables: old fleets keep every value and read licence_number null
 * (no number yet), no document changes, and both files run again as no-ops. Rule 46: the checker finds nothing.
 */
let database: TestDatabase;
let live: string;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("0210_fleet_licence_number + 0211_document_confirmations on a database at 0177", () => {
  it("adds the columns and tables, keeps old fleets and documents, runs again as a no-op", async () => {
    const files = ["migrations/0210_fleet_licence_number.sql", "migrations/0211_document_confirmations.sql"];
    expect(execFileSync("python3", ["tools/check_migrations.py", ...files], { encoding: "utf8" })).toContain("0 finding(s)");
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0177-docnumbers-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(01[89]\d|0[2-9]\d\d)_[^/]*\.sql$/.test(src) });
    expect((await migrate(database.pool, live)).at(-1)).toBe("0177_card_transfer_refusals.sql");
    const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
    await q(`INSERT INTO drivers (driver_id, phone) VALUES ('drv_old', '+46700000001')`);
    await q(`INSERT INTO fleets (fleet_id, name, org_number, country, city_id, zone_id, owner_driver_id, status) VALUES ('flt_old', 'Old AB', '556000-0001', 'SE', 'stockholm_lan', 'Z001', 'drv_old', 'approved')`);
    await q(`INSERT INTO documents (document_id, driver_id, owner_kind, owner_id, type, status) VALUES ('doc_old', 'drv_old', 'driver', 'drv_old', 'taxi_traffic_permit', 'approved')`);
    const fleets = (await q(`SELECT * FROM fleets`)).rows;
    const docs = (await q(`SELECT * FROM documents`)).rows;
    const applied = await migrate(database.pool);
    expect(applied).toContain("0210_fleet_licence_number.sql");
    expect(applied).toContain("0211_document_confirmations.sql");
    expect((await q(`SELECT * FROM fleets`)).rows).toEqual(fleets.map((r) => ({ ...r, licence_number: null, licence_number_updated_at: null, licence_number_updated_by: null })));
    expect((await q(`SELECT * FROM documents`)).rows).toEqual(docs);
    expect((await q(`SELECT count(*)::int AS n FROM fleet_licence_number_history`)).rows[0]).toEqual({ n: 0 });
    expect((await q(`SELECT count(*)::int AS n FROM document_confirmations`)).rows[0]).toEqual({ n: 0 });
    expect(await migrate(database.pool)).toEqual([]);
    for (const f of files) for (const statement of splitSql(readFileSync(join(MIGRATIONS_DIR, f.replace("migrations/", "")), "utf8"))) await q(statement);
    // A confirmation goes with its document.
    await q(`INSERT INTO document_confirmations (document_id, field, value_confirmed, confirmed_by, confirmed_at) VALUES ('doc_old', 'org_number', '556000-0001', 'adm', now())`);
    await q(`DELETE FROM documents WHERE document_id = 'doc_old'`);
    expect((await q(`SELECT count(*)::int AS n FROM document_confirmations`)).rows[0]).toEqual({ n: 0 });
  });
});
