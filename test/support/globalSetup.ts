import { createHash } from "node:crypto";
import pg from "pg";
import { migrate } from "../../src/db/migrate.js";

/**
 * Builds the template database once per test run: every migration applied to the template (TEMPLATE_DB). Each test
 * file then clones it (test/support/db.ts), which takes milliseconds and keeps files from seeing each other.
 */
/** Several test runs on one server (parallel worktrees) get their own template by default: its name comes from the checkout's folder (M24). */
export const TEMPLATE_DB = process.env.TEST_TEMPLATE_DB ?? `movera_test_template_${createHash("sha256").update(process.cwd()).digest("hex").slice(0, 8)}`;

/**
 * Per-run prefix for the databases test files clone (test/support/db.ts). It is derived from TEMPLATE_DB, so two
 * runs with different templates never share a prefix and teardown drops only this run's databases.
 */
export const RUN_DB_PREFIX = `movera_t_${createHash("sha256").update(TEMPLATE_DB).digest("hex").slice(0, 8)}_`;

export function adminUrl(): string {
  return process.env.TEST_DATABASE_URL ?? "postgres://movera:movera@127.0.0.1:5432/movera";
}

export function urlFor(database: string): string {
  const url = new URL(adminUrl());
  url.pathname = `/${database}`;
  return url.toString();
}

export default async function setup(): Promise<() => Promise<void>> {
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${TEMPLATE_DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${TEMPLATE_DB}`);
  } finally {
    await admin.end();
  }
  const pool = new pg.Pool({ connectionString: urlFor(TEMPLATE_DB), max: 1 });
  try {
    await migrate(pool);
    // v0.18.226 (contract.json#adminApproval): production starts with the second approver ON (no settings row). The test
    // template turns it OFF, so the money tests that are not about it keep their single-admin flows; the tests of the
    // second approver (test/admin/second_approval.test.ts) delete this row (= the production default) or set it.
    await pool.query(`INSERT INTO admin_approval_settings (id, on_switch, max_minor, updated_at, updated_by) VALUES (1, false, '{"SEK":200000,"EUR":18000}', now(), 'test-template') ON CONFLICT (id) DO NOTHING`);
    // Counted once, as a running database is: on tables that were never counted the planner guesses ten pages each, and a
    // long question is then sometimes compiled at run time for seconds (the payout run's tests stood still by chance).
    await pool.query("ANALYZE");
  } finally {
    await pool.end();
  }
  return async () => {
    const cleanup = new pg.Client({ connectionString: adminUrl() });
    await cleanup.connect();
    try {
      const left = await cleanup.query<{ datname: string }>(
        "SELECT datname FROM pg_database WHERE datname LIKE $1",
        [`${RUN_DB_PREFIX.replace(/_/g, "\\_")}%`],
      );
      for (const row of left.rows) await cleanup.query(`DROP DATABASE IF EXISTS ${row.datname} WITH (FORCE)`);
      await cleanup.query(`DROP DATABASE IF EXISTS ${TEMPLATE_DB} WITH (FORCE)`);
    } finally {
      await cleanup.end();
    }
  };
}
