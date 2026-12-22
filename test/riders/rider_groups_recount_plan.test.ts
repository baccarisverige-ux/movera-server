import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Executor } from "../../src/db/db.js";
import { runRecount } from "../../src/riders/groups/recount.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * The end of a recount (src/riders/groups/recount.ts finish). Six red CI runs, 2026-12-15 to 12-20: when Postgres had
 * refreshed its statistics before a NEW group was filled, it took the group for one row and compared every rider with
 * every rider, in the member / waiting step and, from the group's second recount on, in the step that removes riders
 * who no longer match. 10,000 riders took more than a minute (0.1 s otherwise).
 */

let database: TestDatabase;
const T0 = new Date("2026-12-09T12:00:00Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

/** `n` riders <prefix>00001 … that speak `language`. */
async function riders(prefix: string, n: number, language: string) {
  await sql`INSERT INTO riders (rider_id, phone, first_name, language, created_at)
    SELECT ${prefix}::text || lpad(i::text, 5, '0'), ${"+46" + prefix}::text || lpad(i::text, 5, '0'), 'R', ${language}, ${T0} FROM generate_series(1, ${n}::int) i`.execute(database.db);
}
async function group(id: string, language: string, maxRiders: number | null = null) {
  await sql`INSERT INTO rider_groups (group_id, name, country, rules, max_riders, recount_state, created_by, created_at, updated_at)
    VALUES (${id}, ${id}, 'SE', ${JSON.stringify([{ key: "language", op: "in", value: [language] }])}::jsonb, ${maxRiders}, 'requested', 'test', ${T0}, ${T0})`.execute(database.db);
}
const ask = (id: string, maxRiders: number | null) => sql`UPDATE rider_groups SET recount_state = 'requested', max_riders = ${maxRiders} WHERE group_id = ${id}`.execute(database.db);
/** Like the housekeeping timer: one transaction. A statement over 15 s is cancelled (it took 60 s and more). */
const recount = (now: Date) => database.db.transaction().execute(async (trx) => {
  await sql`SET LOCAL statement_timeout = '15s'`.execute(trx);
  return runRecount(trx, now);
});
const states = async (id: string, ex: Executor = database.db) => (await sql<{ rider_id: string; state: string }>`
  SELECT rider_id, state FROM rider_group_members WHERE group_id = ${id} ORDER BY rider_id`.execute(ex)).rows;
/** The rule as the recount wrote it before: the rank by (first_matched_at, rider_id), the first maxRiders are members. */
const byRank = async (id: string, maxRiders: number | null) => (await sql<{ rider_id: string; state: string }>`
  SELECT rider_id, CASE WHEN ${maxRiders}::int IS NULL OR n <= ${maxRiders}::int THEN 'member' ELSE 'waiting' END AS state
  FROM (SELECT rider_id, row_number() OVER (ORDER BY first_matched_at, rider_id) AS n FROM rider_group_members WHERE group_id = ${id}) o ORDER BY rider_id`.execute(database.db)).rows;
const count = async (id: string) => (await sql<{ members: number; waiting: number; recount_state: string }>`
  SELECT members, waiting, recount_state FROM rider_groups WHERE group_id = ${id}`.execute(database.db)).rows[0];

beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => database.drop());
beforeEach(async () => {
  await sql`DELETE FROM rider_group_members`.execute(database.db);
  await sql`DELETE FROM rider_groups WHERE built_in_key IS NULL`.execute(database.db);
  await sql`DELETE FROM riders`.execute(database.db);
});

describe("rider group recount: who is a member and who waits", () => {
  it("riders added, removed and kept, with every kind of limit: the same rows as the rank by (first_matched_at, rider_id)", async () => {
    await riders("71", 6, "en");
    await riders("72", 6, "fr");
    await group("rgp_small", "en", 4);
    await recount(at(0));
    expect((await states("rgp_small")).filter((r) => r.state === "member").map((r) => r.rider_id)).toEqual(["7100001", "7100002", "7100003", "7100004"]);
    // Two leave (one member, one waiting), three new ones join later than those who stay.
    await sql`UPDATE riders SET language = 'sv' WHERE rider_id IN ('7100002', '7100006')`.execute(database.db);
    await sql`UPDATE riders SET language = 'en' WHERE rider_id IN ('7200001', '7200003', '7200005')`.execute(database.db);
    // A new match whose id sorts before all others still waits behind those who matched earlier.
    await sql`INSERT INTO riders (rider_id, phone, first_name, language, created_at) VALUES ('7000001', '+467000001', 'R', 'en', ${T0})`.execute(database.db);
    for (const [i, max] of [5, null, 1, 7, 8, 9, 5].entries()) {
      await ask("rgp_small", max);
      await recount(at(10 + i));
      const rows = await states("rgp_small");
      expect(rows.map((r) => r.rider_id)).toEqual(["7000001", "7100001", "7100003", "7100004", "7100005", "7200001", "7200003", "7200005"]);
      expect(rows, `maxRiders ${max}`).toEqual(await byRank("rgp_small", max));
      const members = Math.min(max ?? 8, 8);
      expect(await count("rgp_small")).toEqual({ members, waiting: 8 - members, recount_state: "idle" });
    }
    // The last round (5 places): the four who stayed, then the first of the new ones.
    expect((await states("rgp_small")).filter((r) => r.state === "member").map((r) => r.rider_id)).toEqual(["7000001", "7100001", "7100003", "7100004", "7100005"]);
  });

  it("10,000 riders in a new group right after Postgres refreshed its statistics: done in one short run, and again with changes", async () => {
    await riders("81", 10_000, "en");
    await group("rgp_first", "en");
    await recount(at(100));
    // The bad moment: the statistics know only the first group.
    await sql`ANALYZE rider_group_members, rider_group_recount_hits`.execute(database.db);
    await group("rgp_second", "en", 6_000);
    await recount(at(101));
    expect(await count("rgp_second")).toEqual({ members: 6_000, waiting: 4_000, recount_state: "idle" });
    expect(await states("rgp_second")).toEqual(await byRank("rgp_second", 6_000));
    // 2,000 leave, 1,000 join, still with the old statistics.
    await sql`UPDATE riders SET language = 'sv' WHERE rider_id > '8108000' AND rider_id LIKE '81%'`.execute(database.db);
    await riders("80", 1_000, "en");
    await ask("rgp_second", 8_500);
    await recount(at(102));
    expect(await count("rgp_second")).toEqual({ members: 8_500, waiting: 500, recount_state: "idle" });
    expect(await states("rgp_second")).toEqual(await byRank("rgp_second", 8_500));
  }, 60_000);

  it("two recounts of the same groups at once, while a rider is erased: both finish, the result is right", async () => {
    await riders("91", 300, "fr");
    await group("rgp_two_a", "fr", 100);
    await group("rgp_two_b", "fr");
    for (let round = 0; round < 5; round += 1) {
      await ask("rgp_two_a", 100 + round);
      await ask("rgp_two_b", null);
      const gone = `91${String(300 - round).padStart(5, "0")}`;
      await Promise.all([recount(at(200 + round)), recount(at(200 + round)), database.db.transaction().execute(async (trx) => {
        await sql`DELETE FROM rider_group_members WHERE rider_id = ${gone}`.execute(trx);
        await sql`DELETE FROM rider_group_recount_hits WHERE rider_id = ${gone}`.execute(trx);
      })]);
      // The erased rows come back on the next recount here (the rider itself is still there), so settle once more.
      await ask("rgp_two_a", 100 + round);
      await recount(at(210 + round));
      expect(await states("rgp_two_a")).toEqual(await byRank("rgp_two_a", 100 + round));
      expect(await count("rgp_two_a")).toEqual({ members: 100 + round, waiting: 200 - round, recount_state: "idle" });
      expect((await count("rgp_two_b"))?.recount_state).toBe("idle");
    }
  }, 60_000);
});
