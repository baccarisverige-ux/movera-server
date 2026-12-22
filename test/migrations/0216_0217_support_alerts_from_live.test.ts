import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/** Contract v0.18.231: 0216 (country of a ticket alert) and 0217 (ticketOpenRelease, once) on a database with saved alert settings. */
let database: TestDatabase;
let live: string;
const FILES = ["0216_support_country_team.sql", "0217_ticket_open_critical.sql"];
const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
const again = async (file: string) => {
  for (const statement of splitSql(readFileSync(join(MIGRATIONS_DIR, file), "utf8"))) await q(statement);
};

beforeAll(async () => {
  database = await freshDatabase({ migrated: false });
  live = mkdtempSync(join(tmpdir(), "movera-live-0216-"));
  for (const f of readdirSync(MIGRATIONS_DIR)) if (f.endsWith(".sql") && f < "0216") copyFileSync(join(MIGRATIONS_DIR, f), join(live, f));
  await migrate(database.pool, live);
  await q(`INSERT INTO admins (admin_id, email, name, role) VALUES ('adm_m16', 'm16@movera.test', 'x', 'super')`);
  for (const [country, settings] of [
    ["SE", { sound: { critical: true }, kinds: { ticket_open: { on: true, level: "info" }, no_driver: { level: "info" } } }],
    ["FR", { sound: { critical: false } }],
    ["TN", {}],
    ["NO", { kinds: { ticket_open: { on: false, level: "critical" } } }],
  ] as const) await q(`INSERT INTO admin_alert_book (country, rev, settings) VALUES ($1, 4, $2)`, [country, JSON.stringify(settings)]);
  for (const kind of ["ticket_open", "no_driver"]) {
    await q(`INSERT INTO admin_alerts_live (alert_id, cause_key, kind, country, level, title, title_t, detail, since, state, seen_at, updated_at) VALUES ($1, $1, $1, 'FR', 'info', 'x', '{}', '', now(), 'open', now(), now())`, [kind]);
    await q(`INSERT INTO admin_alert_records (alert_id, kind, level, title, since, status, owner, updated_at) VALUES ($1, $1, 'info', 'x', now(), 'taken', 'adm_m16', now())`, [kind]);
  }
  const ran = await migrate(database.pool);
  for (const file of FILES) expect(ran).toContain(file);
});
afterAll(async () => {
  await database.drop();
  rmSync(live, { recursive: true, force: true });
});

const books = async () => (await q(`SELECT country, rev, settings FROM admin_alert_book ORDER BY country`)).rows;
const audits = async () => (await q(`SELECT admin_id, target_id, detail FROM admin_audit WHERE action = 'alert.settings' ORDER BY target_id`)).rows;

describe("0216 and 0217 on a live database", () => {
  it("lock nothing and have an undo (tools/check_migrations.py)", () => {
    expect(execFileSync("python3", ["tools/check_migrations.py", ...FILES.map((f) => `migrations/${f}`)], { encoding: "utf8" })).toContain("0 finding(s)");
  });

  it("the level is critical in every country with saved settings, nothing else changes, audited by the system", async () => {
    expect(await books()).toEqual([
      { country: "FR", rev: 5, settings: { sound: { critical: false }, kinds: { ticket_open: { level: "critical" } } } },
      { country: "NO", rev: 4, settings: { kinds: { ticket_open: { on: false, level: "critical" } } } },
      { country: "SE", rev: 5, settings: { sound: { critical: true }, kinds: { ticket_open: { on: true, level: "critical" }, no_driver: { level: "info" } } } },
      { country: "TN", rev: 4, settings: {} },
    ]);
    expect(await audits()).toEqual([
      { admin_id: null, target_id: "FR:settings", detail: { reason: "release 0.18.231", before: null, after: "critical" } },
      { admin_id: null, target_id: "SE:settings", detail: { reason: "release 0.18.231", before: "info", after: "critical" } },
    ]);
  });

  it("again: nothing changes, also after staff chose another level", async () => {
    await q(`UPDATE admin_alert_book SET settings = jsonb_set(settings, '{kinds,ticket_open,level}', '"important"') WHERE country = 'SE'`);
    const [before, rows] = [await books(), await audits()];
    for (const file of FILES) await again(file);
    expect(await books()).toEqual(before);
    expect(await audits()).toEqual(rows);
  });

  it("an alert somebody works on gets the country of its ticket; other kinds do not", async () => {
    expect((await q(`SELECT alert_id, country FROM admin_alert_records ORDER BY alert_id`)).rows).toEqual([{ alert_id: "no_driver", country: null }, { alert_id: "ticket_open", country: "FR" }]);
  });
});
