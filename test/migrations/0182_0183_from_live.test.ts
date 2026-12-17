import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * P1 step 4 (contract v0.18.226 adminApproval): 0182 (the setting table, approvals.amount_minor / currency) and 0183
 * (admin_audit refuses UPDATE / DELETE / TRUNCATE) on a database at 0181. Existing approvals and audit rows stay;
 * both files run again as no-ops. Rule 46: 0 findings.
 */
let database: TestDatabase;
let live: string;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("0182 + 0183 on a database at 0181", () => {
  it("adds the setting table and the two columns, makes admin_audit append-only; old rows kept; re-run no-op", async () => {
    expect(execFileSync("python3", ["tools/check_migrations.py", "migrations/0182_second_approval.sql", "migrations/0183_admin_audit_append_only.sql", "migrations/0184_refund_reason.sql"], { encoding: "utf8" })).toContain("0 finding(s)");
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0181-approval-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(018[2-9]|019\d|0[2-9]\d\d)_[^/]*\.sql$/.test(src) });
    expect((await migrate(database.pool, live)).at(-1)).toBe("0181_admin_totp.sql");
    const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
    await q(`INSERT INTO approvals (approval_id, action, target_type, target_id, approve_permission, requested_by, requested_at, expires_at) VALUES ('apr_old', 'trip.refund', 'refund', 'trp_1', 'approval.decide', 'adm_1', now(), now() + interval '1 day')`);
    await q(`INSERT INTO admin_audit (admin_id, action, target_type, target_id, detail, at) VALUES (NULL, 'old.line', 'x', '1', '{}', now())`);
    // Merge-proof (Fable rehearsal): later branches add 0185+; only this file's range is asserted.
    expect((await migrate(database.pool)).filter((f) => f < "0185")).toEqual(["0182_second_approval.sql", "0183_admin_audit_append_only.sql", "0184_refund_reason.sql"]);
    expect((await q(`SELECT approval_id, amount_minor, currency FROM approvals`)).rows).toEqual([{ approval_id: "apr_old", amount_minor: null, currency: null }]);
    expect((await q(`SELECT count(*)::int AS n FROM admin_approval_settings`)).rows).toEqual([{ n: 0 }]);
    await expect(q(`UPDATE admin_audit SET action = 'x'`)).rejects.toThrow(/append-only/);
    await expect(q(`DELETE FROM admin_audit`)).rejects.toThrow(/append-only/);
    await expect(q(`TRUNCATE admin_audit`)).rejects.toThrow(/append-only/);
    for (const f of ["0182_second_approval.sql", "0183_admin_audit_append_only.sql", "0184_refund_reason.sql"]) for (const statement of splitSql(readFileSync(join(MIGRATIONS_DIR, f), "utf8"))) await q(statement);
    expect((await q(`SELECT count(*)::int AS n FROM admin_audit WHERE action = 'old.line'`)).rows).toEqual([{ n: 1 }]);
    // 0184 (P1 step 5): older refunds keep no reason and a 0 share; a wrong code is refused.
    expect((await q(`SELECT count(*)::int AS n FROM refunds WHERE reason_code IS NOT NULL OR driver_share_minor <> 0`)).rows).toEqual([{ n: 0 }]);
    expect((await q(`SELECT convalidated FROM pg_constraint WHERE conname = 'refunds_reason_code_check'`)).rows).toEqual([{ convalidated: true }]);
  });
});
