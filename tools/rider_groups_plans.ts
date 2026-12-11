/**
 * v0.18.210 rider groups (Fable PART 2 step 5): query plans for the three hot queries on a seeded database.
 *
 *   TEST_DATABASE_URL=postgres://movera:movera@127.0.0.1:5432/movera npx tsx tools/rider_groups_plans.ts [riders] [trips]
 *
 * Creates a scratch database (rg_plans_<random>) next to the given one, migrates it, seeds ~50 000 riders and
 * ~200 000 trips (defaults), prints EXPLAIN (ANALYZE, BUFFERS) and timings for
 *   1. one recount batch of 1000 riders with the rules rides + money_spent + zone (the INSERT runRecount sends),
 *   2. the preview with the same rules (the aggregate previewGroup sends, under its 3 s statement_timeout),
 *   3. one members page (listMembers, 50 rows),
 * then the real runRecount / previewGroup / listMembers end to end, and drops the scratch database.
 * Local or CI hosts only: it refuses any host other than localhost / 127.0.0.1 / ::1 (never staging or production).
 */
import { randomBytes } from "node:crypto";
import { sql, type RawBuilder } from "kysely";
import pg from "pg";
import { createDb, createPool } from "../src/db/db.js";
import { migrate } from "../src/db/migrate.js";
import { RECOUNT_BATCH, runRecount } from "../src/riders/groups/recount.js";
import { checkRules, matchSql, type GroupRule } from "../src/riders/groups/rules.js";
import { listMembers, previewGroup } from "../src/riders/groups/service.js";

const RIDERS = Number(process.argv[2] ?? 50_000);
const TRIPS = Number(process.argv[3] ?? 200_000);
const adminUrl = process.env.TEST_DATABASE_URL ?? "postgres://movera:movera@127.0.0.1:5432/movera";
const host = new URL(adminUrl).hostname;
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) {
  console.error(`refusing host ${host}: this script seeds data and is for a local or CI database only`);
  process.exit(2);
}

const NOW = new Date("2026-12-11T12:00:00Z");
const RULES: GroupRule[] = checkRules([
  { key: "rides", op: "gte", value: 3, periodDays: 30 },
  { key: "money_spent", op: "gte", value: 50_000, periodDays: 30 },
  { key: "zone", op: "in", value: ["zon_sthlm"], periodDays: 30 },
], true);

async function main() {
  const name = `rg_plans_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const pool = createPool(url.toString(), 1); // one connection, so SET jit applies to the next EXPLAIN
  const db = createDb(pool);
  try {
    await migrate(pool);
    const t0 = Date.now();
    await sql`INSERT INTO zones (zone_id, name, country, currency, time_zone, kind, center_lat, center_lng, open, south, west, north, east, names, polygon) VALUES
      ('zon_sthlm', 'Stockholm', 'SE', 'SEK', 'Europe/Stockholm', 'operating', 59.33, 18.06, true, 59.2, 17.8, 59.5, 18.3, '{"sv":"Stockholm","en":"Stockholm","fr":"Stockholm"}', '[[59.2,17.8],[59.2,18.3],[59.5,18.3],[59.5,17.8]]'),
      ('zon_upps', 'Uppsala', 'SE', 'SEK', 'Europe/Stockholm', 'operating', 59.86, 17.64, true, 59.8, 17.5, 59.95, 17.8, '{"sv":"Uppsala","en":"Uppsala","fr":"Uppsala"}', '[[59.8,17.5],[59.8,17.8],[59.95,17.8],[59.95,17.5]]')
      ON CONFLICT (zone_id) DO NOTHING`.execute(db);
    await sql`INSERT INTO riders (rider_id, phone, first_name, created_at, rating_sum, rating_count)
      SELECT 'rdr_s' || lpad(n::text, 7, '0'), '+4672' || lpad(n::text, 7, '0'), 'Seed', ${NOW}::timestamptz - (n % 400) * interval '1 day',
             (n % 11) * 5, 10 FROM generate_series(1, ${RIDERS}::int) n`.execute(db);
    // Trips: riders picked by a hash so some ride a lot and many ride little; 75 % completed; ended in the last 120 days.
    await sql`INSERT INTO trips (trip_id, rider_id, zone_id, kind, category_id, status, pickup, dropoff, currency, fare_minor, booked_fare_minor, payment_method, started_at, ended_at, created_at, updated_at)
      SELECT 'trp_s' || lpad(n::text, 8, '0'),
             'rdr_s' || lpad((1 + (hashint4(n) & 2147483647) % ${RIDERS}::int)::text, 7, '0'),
             CASE WHEN n % 4 = 0 THEN 'zon_upps' ELSE 'zon_sthlm' END, 'live', 'standard',
             CASE WHEN n % 4 = 3 THEN 'cancelled_by_rider' ELSE 'completed' END,
             '{"lat":59.33,"lng":18.06,"address":"x"}'::jsonb, '{"lat":59.34,"lng":18.07,"address":"y"}'::jsonb,
             'SEK', 8000 + (n % 50) * 600, 8000 + (n % 50) * 600, 'card',
             ${NOW}::timestamptz - ((hashint4(n * 7) & 2147483647) % (120 * 1440)) * interval '1 minute',
             ${NOW}::timestamptz - ((hashint4(n * 7) & 2147483647) % (120 * 1440)) * interval '1 minute',
             ${NOW}::timestamptz - ((hashint4(n * 7) & 2147483647) % (120 * 1440)) * interval '1 minute' - interval '20 minutes',
             ${NOW}::timestamptz - ((hashint4(n * 7) & 2147483647) % (120 * 1440)) * interval '1 minute'
      FROM generate_series(1, ${TRIPS}::int) n`.execute(db);
    await sql`VACUUM ANALYZE`.execute(db); // like a live table: hint bits set, statistics fresh
    console.log(`seeded ${RIDERS} riders, ${TRIPS} trips in ${Date.now() - t0} ms (PostgreSQL ${(await sql<{ server_version: string }>`SHOW server_version`.execute(db)).rows[0]!.server_version})`);

    const where = matchSql("SE", RULES, { now: NOW, currency: "SEK" });
    await sql`INSERT INTO rider_groups (group_id, name, country, rules, recount_state, created_by, created_at, updated_at)
      VALUES ('rgp_plans', 'Plans', 'SE', ${JSON.stringify(RULES)}::jsonb, 'requested', 'adm_plans', ${NOW}, ${NOW})`.execute(db);

    const explain = async (title: string, query: RawBuilder<unknown>, rollback = false) => {
      const run = async (ex: typeof db | Parameters<Parameters<ReturnType<typeof db.transaction>["execute"]>[0]>[0]) =>
        (await sql<{ "QUERY PLAN": string }>`EXPLAIN (ANALYZE, BUFFERS) ${query}`.execute(ex)).rows.map((r) => r["QUERY PLAN"]);
      let lines: string[] = [];
      if (rollback) {
        await db.transaction().execute(async (trx) => {
          lines = await run(trx);
          throw new Rollback();
        }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
      } else lines = await run(db);
      console.log(`\n### ${title}\n\`\`\`\n${lines.join("\n")}\n\`\`\``);
    };

    // 1. One recount batch of 1000 riders (the INSERT of runRecount, rolled back).
    const ids = (await sql<{ rider_id: string }>`SELECT rider_id FROM riders WHERE rider_id > '' ORDER BY rider_id LIMIT ${RECOUNT_BATCH}`.execute(db)).rows.map((r) => r.rider_id);
    await explain("1. recount batch: 1000 riders, rides + money_spent + zone", sql`INSERT INTO rider_group_recount_hits (group_id, rider_id)
      SELECT ${"rgp_plans"}, r.rider_id FROM riders r WHERE r.rider_id = ANY(${ids}::text[]) AND ${where} ON CONFLICT DO NOTHING`, true);

    // 2. The preview aggregate with the same rules.
    const since30 = new Date(NOW.getTime() - 30 * 86_400_000);
    const m = sql`(SELECT r.rider_id, r.first_name, r.rating_sum, r.rating_count,
        (SELECT count(*) FROM trips t WHERE t.rider_id = r.rider_id AND t.status = 'completed' AND t.ended_at >= ${since30} AND t.ended_at <= ${NOW}) AS rides30,
        (SELECT coalesce(sum(t.fare_minor), 0) FROM trips t WHERE t.rider_id = r.rider_id AND t.status = 'completed' AND t.ended_at >= ${since30} AND t.ended_at <= ${NOW} AND t.currency = ${"SEK"}) AS spent30
      FROM riders r WHERE ${where})`;
    await explain("2a. preview: same rules, whole country, server default (jit on)", sql`SELECT count(*) AS matches, avg(rides30), avg(spent30),
        avg(CASE WHEN rating_count > 0 THEN rating_sum::numeric / rating_count END) FROM ${m} AS m`);
    await sql`SET jit = off`.execute(db);
    await explain("2b. preview: the same with jit off (what previewGroup sets in its transaction)", sql`SELECT count(*) AS matches, avg(rides30), avg(spent30),
        avg(CASE WHEN rating_count > 0 THEN rating_sum::numeric / rating_count END) FROM ${m} AS m`);

    await sql`RESET jit`.execute(db);
    // End to end: the real recount, then the members page.
    let s = Date.now();
    await runRecount(db, NOW);
    const recountMs = Date.now() - s;
    const g = (await sql<{ members: number }>`SELECT members FROM rider_groups WHERE group_id = 'rgp_plans'`.execute(db)).rows[0]!;
    await explain("3. members page: first 50 by position", sql`SELECT o.rider_id, o.state, o.first_matched_at, o.n, r.first_name FROM (
        SELECT rider_id, state, first_matched_at, row_number() OVER (ORDER BY first_matched_at, rider_id) AS n FROM rider_group_members WHERE group_id = ${"rgp_plans"}) o
      JOIN riders r ON r.rider_id = o.rider_id WHERE o.n > ${0} AND (${null}::text IS NULL OR o.state = ${null}) ORDER BY o.n LIMIT ${51}`);

    const who = { actor: "admin" as const, subjectId: "adm_plans", sessionId: "s", zones: ["*"], perms: ["riders.read", "riders.promotions", "riders.viewSensitive"] };
    s = Date.now();
    const preview = await previewGroup(db, who, { country: "SE", rules: RULES }, NOW);
    const previewMs = Date.now() - s;
    s = Date.now();
    const page = await listMembers(db, who, "rgp_plans", { limit: 50 });
    const pageMs = Date.now() - s;
    console.log(`\n### timings (end to end, this machine)\n| step | result | ms |\n|---|---|---|`);
    console.log(`| runRecount, whole country (${Math.ceil(RIDERS / RECOUNT_BATCH)} batches) | ${g.members} members | ${recountMs} |`);
    console.log(`| previewGroup (3 s statement_timeout) | ${preview.matches} matches | ${previewMs} |`);
    console.log(`| listMembers, 50 rows | ${page.items.length} rows | ${pageMs} |`);
  } finally {
    await db.destroy();
    if (!pool.ended) await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  }
}

class Rollback extends Error {}

await main();
