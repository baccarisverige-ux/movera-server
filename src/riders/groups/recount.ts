import { sql } from "kysely";
import type { Executor } from "../../db/db.js";
import { checkRules, matchSql, type GroupRule } from "./rules.js";

/**
 * v0.18.210 (contract.json#riderGroups.recount / .maxRiders; Fable round 3 fixes 2 and 3): the bounded recount.
 * A run reads riders in batches by riderId into rider_group_recount_hits and stops when `shouldStop` says so (the run's
 * time limit); the next run goes on from the cursor (state partial). Members and the wait list change only when every
 * batch is done: riders who stopped matching leave, new matches join with first_matched_at = now, those who keep
 * matching keep their first_matched_at; then the first maxRiders by (first_matched_at, rider_id) are members, the rest wait.
 * Rider ids are never logged.
 */

export const RIDER_GROUP_RECOUNT = "rider_group_recount";
export const RECOUNT_BATCH = 1000;
const RECOUNT_ZONE = "Europe/Stockholm";
const NIGHTLY_AGAIN_MS = 20 * 3_600_000;

type GroupRow = {
  group_id: string; country: string | null; rules: GroupRule[]; max_riders: number | null; status: string;
  recount_state: "idle" | "requested" | "running" | "partial"; recount_cursor: string | null; recount_started_at: Date | null;
};

export type Settings = { nightlyRecountOn: boolean; recountHourLocal: number; runSeconds: number; version: number };

export async function readSettings(ex: Executor): Promise<Settings> {
  const row = (await sql<{ nightly_recount_on: boolean; recount_hour_local: number; run_seconds: number; version: number }>`
    SELECT nightly_recount_on, recount_hour_local, run_seconds, version FROM rider_group_settings WHERE id = 1`.execute(ex)).rows[0];
  return { nightlyRecountOn: row?.nightly_recount_on ?? false, recountHourLocal: row?.recount_hour_local ?? 3, runSeconds: row?.run_seconds ?? 60, version: row?.version ?? 1 };
}

/** The currency money rules of a country group use (its zones' currency). */
export async function countryCurrency(ex: Executor, country: string | null): Promise<string | null> {
  if (country === null) return null;
  const row = (await sql<{ currency: string }>`SELECT currency FROM zones WHERE country = ${country} ORDER BY zone_id LIMIT 1`.execute(ex)).rows[0];
  return row?.currency.trim() ?? null;
}

function localHour(now: Date): number {
  return Number(new Intl.DateTimeFormat("en-GB", { timeZone: RECOUNT_ZONE, hour: "2-digit", hourCycle: "h23" }).format(now));
}

/** The nightly switch (off by default): at the chosen local hour every active group not counted in the last 20 h is asked for. */
export async function requestNightly(ex: Executor, now: Date, settings: Settings): Promise<number> {
  if (!settings.nightlyRecountOn || localHour(now) !== settings.recountHourLocal) return 0;
  const res = await sql`UPDATE rider_groups SET recount_state = 'requested'
    WHERE status = 'active' AND recount_state = 'idle' AND (last_counted_at IS NULL OR last_counted_at < ${new Date(now.getTime() - NIGHTLY_AGAIN_MS)})`.execute(ex);
  return Number(res.numAffectedRows ?? 0n);
}

/** Ends a run: membership from the hits, the wait list, the counts. */
async function finish(ex: Executor, g: GroupRow, now: Date): Promise<void> {
  // Both big steps here must not depend on the table statistics: right after a refresh they do not know a new group yet,
  // Postgres takes it for one row and compares every rider with every rider (10,000 riders: more than a minute).
  // OFFSET 0 keeps this a look-up by key for each rider instead of a join of the two lists.
  await sql`DELETE FROM rider_group_members m WHERE m.group_id = ${g.group_id}
    AND NOT EXISTS (SELECT 1 FROM rider_group_recount_hits h WHERE h.group_id = m.group_id AND h.rider_id = m.rider_id OFFSET 0)`.execute(ex);
  await sql`INSERT INTO rider_group_members (group_id, rider_id, state, first_matched_at)
    SELECT h.group_id, h.rider_id, 'waiting', ${now} FROM rider_group_recount_hits h WHERE h.group_id = ${g.group_id}
    ON CONFLICT (group_id, rider_id) DO NOTHING`.execute(ex);
  // The first maxRiders by (first_matched_at, rider_id) are members: everyone before the first rider without a place (no
  // such rider = all fit). That one row is looked up once.
  await sql`UPDATE rider_group_members m SET state = CASE WHEN ${g.max_riders}::int IS NOT NULL AND (m.first_matched_at, m.rider_id) >=
      (SELECT o.first_matched_at, o.rider_id FROM rider_group_members o WHERE o.group_id = ${g.group_id} ORDER BY o.first_matched_at, o.rider_id OFFSET ${g.max_riders}::int LIMIT 1)
      THEN 'waiting' ELSE 'member' END
    WHERE m.group_id = ${g.group_id}`.execute(ex);
  await sql`DELETE FROM rider_group_recount_hits WHERE group_id = ${g.group_id}`.execute(ex);
  await sql`UPDATE rider_groups SET
      members = (SELECT count(*) FROM rider_group_members WHERE group_id = ${g.group_id} AND state = 'member'),
      waiting = (SELECT count(*) FROM rider_group_members WHERE group_id = ${g.group_id} AND state = 'waiting'),
      last_counted_at = ${now}, recount_state = 'idle', recount_cursor = NULL, recount_started_at = NULL
    WHERE group_id = ${g.group_id}`.execute(ex);
}

export type RunOptions = { batchSize?: number; shouldStop?: () => boolean };

/**
 * Works on every group that asked for a recount (oldest first) until `shouldStop`. Returns true when a group is left
 * partial (the timer comes back soon), false when all are done.
 */
export async function runRecount(ex: Executor, now: Date, options: RunOptions = {}): Promise<boolean> {
  const batch = options.batchSize ?? RECOUNT_BATCH;
  const stop = options.shouldStop ?? (() => false);
  const groups = (await sql<GroupRow>`SELECT group_id, country, rules, max_riders, status, recount_state, recount_cursor, recount_started_at
    FROM rider_groups WHERE recount_state <> 'idle' ORDER BY coalesce(recount_started_at, updated_at), group_id`.execute(ex)).rows;
  for (const g of groups) {
    if (g.status !== "active") {
      await sql`DELETE FROM rider_group_recount_hits WHERE group_id = ${g.group_id}`.execute(ex);
      await sql`UPDATE rider_groups SET recount_state = 'idle', recount_cursor = NULL, recount_started_at = NULL WHERE group_id = ${g.group_id}`.execute(ex);
      continue;
    }
    if (g.recount_state === "requested") {
      await sql`DELETE FROM rider_group_recount_hits WHERE group_id = ${g.group_id}`.execute(ex);
      await sql`UPDATE rider_groups SET recount_state = 'running', recount_cursor = NULL, recount_started_at = ${now}, recount_riders_read = 0 WHERE group_id = ${g.group_id}`.execute(ex);
      g.recount_cursor = null;
      g.recount_started_at = now;
    }
    // Every batch of one run uses the run's own instant, so a run that spans several timers counts one moment.
    const at = g.recount_started_at ?? now;
    const ctx = { now: at, currency: await countryCurrency(ex, g.country) };
    const where = matchSql(g.country, checkRules(g.rules, true), ctx);
    let cursor = g.recount_cursor;
    for (;;) {
      if (stop()) {
        await sql`UPDATE rider_groups SET recount_state = 'partial', recount_cursor = ${cursor} WHERE group_id = ${g.group_id}`.execute(ex);
        return true;
      }
      const ids = (await sql<{ rider_id: string }>`SELECT rider_id FROM riders WHERE rider_id > ${cursor ?? ""} ORDER BY rider_id LIMIT ${batch}`.execute(ex)).rows.map((r) => r.rider_id);
      if (ids.length === 0) break;
      await sql`INSERT INTO rider_group_recount_hits (group_id, rider_id)
        SELECT ${g.group_id}, r.rider_id FROM riders r WHERE r.rider_id = ANY(${ids}::text[]) AND ${where}
        ON CONFLICT DO NOTHING`.execute(ex);
      cursor = ids[ids.length - 1]!;
      await sql`UPDATE rider_groups SET recount_state = 'running', recount_cursor = ${cursor}, recount_riders_read = recount_riders_read + ${ids.length} WHERE group_id = ${g.group_id}`.execute(ex);
      if (ids.length < batch) break;
    }
    await finish(ex, g, now);
  }
  return false;
}

/**
 * The housekeeping clean-up shape (jobs/housekeeping.ts CLEANUPS): returns `limit` while a group is left partial (the
 * timer comes back in seconds), else 0 (back in an hour, when the nightly hour is checked again).
 */
export async function riderGroupRecountTick(ex: Executor, now: Date, limit: number): Promise<number> {
  const settings = await readSettings(ex);
  await requestNightly(ex, now, settings);
  const started = Date.now();
  const more = await runRecount(ex, now, { shouldStop: () => Date.now() - started > settings.runSeconds * 1000 });
  return more ? limit : 0;
}
