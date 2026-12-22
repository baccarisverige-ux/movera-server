import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/** Contract v0.18.231: 0215 (support chat) on a database at everything below it, with tickets in every state. */
let database: TestDatabase;
let live: string;
const FILE = "0215_support_chat.sql";

beforeAll(async () => {
  database = await freshDatabase({ migrated: false });
  live = mkdtempSync(join(tmpdir(), "movera-live-0215-"));
  for (const f of readdirSync(MIGRATIONS_DIR)) if (f.endsWith(".sql") && f < "0215") copyFileSync(join(MIGRATIONS_DIR, f), join(live, f));
  await migrate(database.pool, live);
});
afterAll(async () => {
  await database.drop();
  rmSync(live, { recursive: true, force: true });
});

describe("0215 on a live database", () => {
  it("locks nothing and has an undo (tools/check_migrations.py)", () => {
    expect(execFileSync("python3", ["tools/check_migrations.py", `migrations/${FILE}`], { encoding: "utf8" })).toContain("0 finding(s)");
  });

  it("old tickets start as read, the staff who answered are known, a held chat counts from now, an ended one is free; twice = once", async () => {
    const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
    await q(`INSERT INTO riders (rider_id, phone) VALUES ('rdr_m15', '+46700002150')`);
    for (const a of ["a", "b"]) await q(`INSERT INTO admins (admin_id, email, name, role) VALUES ($1, $2, 'x', 'support')`, [`adm_m15_${a}`, `m15${a}@movera.test`]);
    for (const [status, held] of [["open", true], ["pending", false], ["resolved", true], ["closed", true]] as const) {
      await q(`INSERT INTO support_tickets (ticket_id, opened_by, rider_id, category, subject, status, assigned_admin_id, created_at, updated_at, last_message_at) VALUES ($1, 'rider', 'rdr_m15', 'help', 'x', $2, $3, now(), now(), now())`, [`tkt_m15_${status}`, status, held ? "adm_m15_a" : null]);
    }
    const say = (ticket: string, sender: string, admin: string | null) => q(`INSERT INTO ticket_messages (message_id, ticket_id, sender, admin_id, text, at) VALUES ('tmg_' || gen_random_uuid(), $1, $2, $3, 'x', now())`, [ticket, sender, admin]);
    await say("tkt_m15_open", "rider", null);
    for (const a of ["b", "a", "b"]) await say("tkt_m15_open", "support", `adm_m15_${a}`);
    expect(await migrate(database.pool)).toContain(FILE);
    const read = async () => (await q(`SELECT ticket_id, assigned_admin_id AS held, taken_at IS NOT NULL AS taken, worked_by, person_read_n::int AS read_n, (SELECT max(n)::int FROM ticket_messages) AS newest FROM support_tickets ORDER BY ticket_id`)).rows;
    const after = await read();
    expect(after.map(({ newest, read_n, ...t }) => ({ ...t, read: read_n === newest }))).toEqual([
      { ticket_id: "tkt_m15_closed", held: null, taken: false, worked_by: [], read: true },
      { ticket_id: "tkt_m15_open", held: "adm_m15_a", taken: true, worked_by: ["adm_m15_b", "adm_m15_a"], read: true },
      { ticket_id: "tkt_m15_pending", held: null, taken: false, worked_by: [], read: true },
      { ticket_id: "tkt_m15_resolved", held: null, taken: false, worked_by: [], read: true },
    ]);
    for (const statement of splitSql(readFileSync(join(MIGRATIONS_DIR, FILE), "utf8"))) await q(statement);
    expect(await read()).toEqual(after);
    // A new ticket starts at 0, so the first answer is unread.
    await q(`INSERT INTO support_tickets (ticket_id, opened_by, rider_id, category, subject, created_at, updated_at, last_message_at) VALUES ('tkt_m15_new', 'rider', 'rdr_m15', 'help', 'x', now(), now(), now())`);
    expect((await q(`SELECT person_read_n::int AS n FROM support_tickets WHERE ticket_id = 'tkt_m15_new'`)).rows).toEqual([{ n: 0 }]);
  });
});
