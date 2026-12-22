import pg from "pg";
import type { TestDatabase } from "./db.js";

/**
 * Prints each statement of this test database that runs (or waits for a lock) for more than `seconds`, once, with what
 * it waits for. For a test that timed out in CI and never locally: the log then names the statement. Only the text with
 * $1, $2 is printed, never a value. It changes no result and no time limit.
 */
export async function watchSlowStatements(database: TestDatabase, seconds = 5): Promise<() => Promise<void>> {
  const client = new pg.Client({ connectionString: database.url });
  client.on("error", () => undefined);
  await client.connect();
  const seen = new Set<string>();
  let last: Promise<void> = Promise.resolve();
  const look = async () => {
    const rows = await client.query<{ pid: number; started: string; s: number; waits: string | null; blocked_by: number[]; query: string }>(
      `SELECT pid, query_start::text AS started, extract(epoch FROM clock_timestamp() - query_start)::int AS s,
              wait_event_type || ':' || wait_event AS waits, pg_blocking_pids(pid) AS blocked_by, query
       FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active'
         AND query_start < clock_timestamp() - $1::int * interval '1 second' AND query NOT ILIKE 'LISTEN%'`, [seconds]);
    for (const r of rows.rows) {
      const key = `${r.pid}|${r.started}`;
      if (seen.has(key)) continue;
      seen.add(key);
      console.warn(`slow statement (${r.s} s so far, waits for ${r.waits ?? "nothing: it is working"}, blocked by ${r.blocked_by.join(", ") || "nobody"}): ${r.query.replace(/\s+/g, " ").slice(0, 600)}`);
    }
  };
  const timer = setInterval(() => void (last = last.then(look).catch(() => undefined)), 1000);
  return async () => {
    clearInterval(timer);
    await last;
    await client.end().catch(() => undefined);
  };
}
