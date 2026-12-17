import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * P1 step 3 (contract v0.18.226 adminTwoFactor): migration 0181 on a database at 0180. Four new tables; admins untouched;
 * the switch row is absent (= OFF); runs again as a no-op. Rule 46: 0 findings.
 */
let database: TestDatabase;
let live: string;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("0181_admin_totp on a database at 0180", () => {
  it("adds the four tables, leaves admins as they were, keeps the switch OFF; runs again as a no-op; the checks hold", async () => {
    expect(execFileSync("python3", ["tools/check_migrations.py", "migrations/0181_admin_totp.sql"], { encoding: "utf8" })).toContain("0 finding(s)");
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0180-totp-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(018[1-9]|019\d|0[2-9]\d\d)_[^/]*\.sql$/.test(src) });
    expect((await migrate(database.pool, live)).at(-1)).toBe("0180_phone_change_tries.sql");
    const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
    await q(`INSERT INTO admins (admin_id, email, name, role, created_at, updated_at) VALUES ('adm_1', 'a@movera.test', 'A', 'super', now(), now())`);
    const before = (await q(`SELECT * FROM admins ORDER BY admin_id`)).rows;
    expect((await migrate(database.pool)).at(0)).toBe("0181_admin_totp.sql");
    expect((await q(`SELECT * FROM admins ORDER BY admin_id`)).rows).toEqual(before);
    expect((await q(`SELECT count(*)::int AS n FROM admin_security_settings`)).rows).toEqual([{ n: 0 }]);
    await expect(q(`INSERT INTO admin_security_settings (id, totp_required, updated_at) VALUES (2, true, now())`)).rejects.toThrow();
    await expect(q(`INSERT INTO admin_totp (admin_id, secret_enc, key_id, enrolled_at) VALUES ('nobody', '\\x00', 'k', now())`)).rejects.toThrow();
    await q(`INSERT INTO admin_totp (admin_id, secret_enc, key_id, enrolled_at) VALUES ('adm_1', '\\x00', 'k', now())`);
    for (const statement of splitSql(readFileSync(join(MIGRATIONS_DIR, "0181_admin_totp.sql"), "utf8"))) await q(statement);
    expect((await q(`SELECT count(*)::int AS n FROM admin_totp`)).rows).toEqual([{ n: 1 }]);
  });
});
