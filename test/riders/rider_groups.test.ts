import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { housekeepingHandlers, HOUSEKEEPING_KINDS } from "../../src/jobs/housekeeping.js";
import { RIDER_GROUP_RECOUNT, runRecount, riderGroupRecountTick } from "../../src/riders/groups/recount.js";
import { permissionsOf, ADMIN_ROLES } from "../../src/admin/permissions.js";
import { ruleProblem, RULE_KEYS } from "../../src/riders/groups/rules.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * v0.18.210 (contract.json#riderGroups; Lane C job 1 step S-2 with the Fable round 3 fixes): rider groups. The routes come
 * from buildApp (src/app.ts registers riderGroupRoutes), so these tests go through the real app.
 */

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-09T12:00:00Z") };
const DAY = 86_400_000;
const ago = (days: number) => new Date(clock.now.getTime() - days * DAY);
const fx = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/rider_groups.json`, "utf8")) as {
  rejected: { rule: Record<string, unknown>; reason: string }[];
  accepted: Record<string, unknown>[];
};

let superH: Record<string, string>;
let viewerH: Record<string, string>;

const GOLD = [
  { key: "rides", op: "gte", value: 3, periodDays: 30 },
  { key: "rating", op: "gte", value: 4.5 },
];

let phoneN = 0;
async function rider(id: string, o: { joinedDaysAgo?: number; rating?: [number, number]; phone?: string; language?: string } = {}) {
  await sql`INSERT INTO riders (rider_id, phone, first_name, email, language, created_at, rating_sum, rating_count)
    VALUES (${id}, ${o.phone ?? "+4670" + String(++phoneN).padStart(7, "0")}, ${"Rider " + id.slice(-3)}, NULL, ${o.language ?? null},
            ${ago(o.joinedDaysAgo ?? 200)}, ${(o.rating ?? [0, 0])[0]}, ${(o.rating ?? [0, 0])[1]})`.execute(database.db);
}
let tripN = 0;
async function ride(riderId: string, o: { zone?: string; daysAgo?: number; fare?: number; status?: string; dropoff?: [number, number] } = {}) {
  const at = ago(o.daysAgo ?? 2);
  const drop = o.dropoff ?? [59.33, 18.06];
  await sql`INSERT INTO trips (trip_id, rider_id, zone_id, kind, category_id, status, pickup, dropoff, currency, fare_minor, booked_fare_minor, payment_method, started_at, ended_at, created_at, updated_at)
    VALUES (${"trp_g" + String(++tripN).padStart(6, "0")}, ${riderId}, ${o.zone ?? "zon_sthlm"}, 'live', 'standard', ${o.status ?? "completed"},
      ${JSON.stringify({ lat: 59.33, lng: 18.06, address: "x" })}::jsonb, ${JSON.stringify({ lat: drop[0], lng: drop[1], address: "y" })}::jsonb,
      'SEK', ${o.fare ?? 20_000}, ${o.fare ?? 20_000}, 'card', ${at}, ${at}, ${at}, ${at})`.execute(database.db);
}
const groupRow = async (id: string) => (await sql<{ members: number; waiting: number; recount_state: string; recount_riders_read: number; last_counted_at: Date | null }>`
  SELECT members, waiting, recount_state, recount_riders_read, last_counted_at FROM rider_groups WHERE group_id = ${id}`.execute(database.db)).rows[0]!;
const membersOf = async (id: string) => (await sql<{ rider_id: string; state: string; first_matched_at: Date }>`
  SELECT rider_id, state, first_matched_at FROM rider_group_members WHERE group_id = ${id} ORDER BY first_matched_at, rider_id`.execute(database.db)).rows;
const recount = () => runRecount(database.db, clock.now);

async function create(body: Record<string, unknown>, h = superH) {
  return call(app, "POST", "/admin/rider-groups", h, { name: "Gold riders", country: "SE", rules: GOLD, ...body });
}

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  await sql`INSERT INTO zones (zone_id, name, country, currency, time_zone, kind, center_lat, center_lng, open, south, west, north, east, names, polygon) VALUES
    ('zon_sthlm', 'Stockholm', 'SE', 'SEK', 'Europe/Stockholm', 'operating', 59.33, 18.06, true, 59.2, 17.8, 59.5, 18.3, '{"sv":"Stockholm","en":"Stockholm","fr":"Stockholm"}', '[[59.2,17.8],[59.2,18.3],[59.5,18.3],[59.5,17.8]]'),
    ('zon_upps', 'Uppsala', 'SE', 'SEK', 'Europe/Stockholm', 'operating', 59.86, 17.64, true, 59.8, 17.5, 59.95, 17.8, '{"sv":"Uppsala","en":"Uppsala","fr":"Uppsala"}', '[[59.8,17.5],[59.8,17.8],[59.95,17.8],[59.95,17.5]]')
    ON CONFLICT (zone_id) DO NOTHING`.execute(database.db);
  superH = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
  viewerH = (await adminSession(app, database.db, "viewer", { now: clock.now })).headers;
});
afterAll(async () => {
  await app?.close();
  await database?.drop();
});
beforeEach(async () => {
  await sql`DELETE FROM rider_group_preview_hits`.execute(database.db);
});

describe("rider groups (contract.json#riderGroups)", () => {
  it("forbidden_key_400: the fixture's rejected rules answer their reason; age / gender / Home are filter_not_allowed", async () => {
    expect(RULE_KEYS).toHaveLength(26);
    for (const r of fx.rejected) expect(ruleProblem(r.rule), JSON.stringify(r.rule)).toBe(r.reason);
    for (const r of fx.accepted) expect(ruleProblem(r), JSON.stringify(r)).toBeNull();
    for (const key of ["age", "gender", "home", "birthDate", "address"]) {
      const res = await create({ rules: [{ key, op: "gte", value: 1 }] });
      expect(res.statusCode).toBe(400);
      expect(res.json().reason).toBe("filter_not_allowed");
    }
    const preview = await call(app, "POST", "/admin/rider-groups/preview", superH, { country: "SE", rules: [{ key: "gender", op: "eq", value: "f" }] });
    expect(preview.json().reason).toBe("filter_not_allowed");
  });

  it("built-ins come from the server, first and read-only (one definition); built_in_cannot_edit", async () => {
    const list = await call(app, "GET", "/admin/rider-groups?country=SE", viewerH);
    expect(list.statusCode).toBe(200);
    const items = list.json().items as { groupId: string; builtInKey?: string; builtIn: boolean; rules: unknown[] }[];
    expect(items.slice(0, 3).map((g) => g.builtInKey)).toEqual(["new", "loyal", "inactive"]);
    const contract = JSON.parse(readFileSync(`${CONTRACTS_DIR}/contract.json`, "utf8")).riderGroups.builtIns;
    for (const g of items.slice(0, 3)) expect(g.rules).toEqual(contract[g.builtInKey!].rules);
    const put = await call(app, "PUT", "/admin/rider-groups/rgp_new", superH, { expectedVersion: 1, name: "Mine" });
    expect(put.statusCode).toBe(409);
    expect(put.json().reason).toBe("built_in_group");
    const del = await call(app, "DELETE", "/admin/rider-groups/rgp_loyal?expectedVersion=1", superH);
    expect(del.json().reason).toBe("built_in_group");
    // A viewer reads but never writes.
    expect((await create({}, viewerH)).statusCode).toBe(403);
  });

  it("create_preview_save + place: past rides only, never Home (Uppsala rider with Home in Stockholm)", async () => {
    await rider("rdr_p001", { rating: [49, 10] });
    for (let i = 0; i < 4; i += 1) await ride("rdr_p001", { daysAgo: 3 + i });
    await rider("rdr_p002", { rating: [47, 10] });
    for (let i = 0; i < 3; i += 1) await ride("rdr_p002", { zone: "zon_upps", daysAgo: 4 + i });
    await sql`INSERT INTO rider_places (place_id, rider_id, kind, label, lat, lng, address, created_at, updated_at) VALUES ('plc_home1', 'rdr_p002', 'home', 'Home', 59.33, 18.06, 'Stockholm', now(), now())`.execute(database.db);
    const preview = await call(app, "POST", "/admin/rider-groups/preview", superH, { country: "SE", rules: [...GOLD, { key: "zone", op: "in", value: ["zon_sthlm"], periodDays: 30 }], maxRiders: 500 });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({ matches: 1, placesLeft: 499, waiting: 0, avgRating: 4.9 });
    expect(preview.json().examples.map((e: { riderId: string }) => e.riderId)).toEqual(["rdr_p001"]);
    const upps = await call(app, "POST", "/admin/rider-groups/preview", superH, { country: "SE", rules: [{ key: "zone", op: "in", value: ["zon_upps"], periodDays: 30 }] });
    expect(upps.json().matches).toBe(1);
    expect(upps.json().examples[0].riderId).toBe("rdr_p002");
    const saved = await create({ name: "Stockholm gold", rules: [...GOLD, { key: "zone", op: "in", value: ["zon_sthlm"], periodDays: 30 }], maxRiders: 500 });
    expect(saved.statusCode).toBe(201);
    expect(saved.json()).toMatchObject({ name: "Stockholm gold", country: "SE", builtIn: false, maxRiders: 500, whenFull: "wait_list", members: 0, status: "active", recount: { state: "requested" }, usedBy: [] });
    expect(saved.json()).not.toHaveProperty("promotion");
    await recount();
    const read = await call(app, "GET", `/admin/rider-groups/${saved.json().groupId}`, viewerH);
    expect(read.json()).toMatchObject({ members: 1, waiting: 0, recount: { state: "idle" } });
    expect((await membersOf(saved.json().groupId)).map((m) => m.rider_id)).toEqual(["rdr_p001"]);
  });

  it("max_full_others_wait_in_first_match_order; recount twice keeps order and first_matched_at; member_stops_matching_next_waiting_enters", async () => {
    const ids = ["rdr_m001", "rdr_m002", "rdr_m003", "rdr_m004"];
    for (const id of ids) {
      await rider(id, { rating: [48, 10], language: "fr" });
      for (let i = 0; i < 3; i += 1) await ride(id, { daysAgo: 2 + i });
    }
    const g = (await create({ name: "Max 2", rules: [...GOLD, { key: "zone", op: "in", value: ["zon_sthlm"], periodDays: 30 }, { key: "language", op: "in", value: ["fr"] }], maxRiders: 2 })).json();
    // m003 and m004 matched first (an earlier recount); m001 and m002 match later.
    await sql`UPDATE riders SET rating_sum = 10 WHERE rider_id IN ('rdr_m001', 'rdr_m002')`.execute(database.db);
    await recount();
    clock.now = new Date(clock.now.getTime() + 60_000);
    await sql`UPDATE riders SET rating_sum = 48 WHERE rider_id IN ('rdr_m001', 'rdr_m002')`.execute(database.db);
    await sql`UPDATE rider_groups SET recount_state = 'requested' WHERE group_id = ${g.groupId}`.execute(database.db);
    await recount();
    const first = await membersOf(g.groupId);
    expect(first.map((m) => [m.rider_id, m.state])).toEqual([["rdr_m003", "member"], ["rdr_m004", "member"], ["rdr_m001", "waiting"], ["rdr_m002", "waiting"]]);
    expect(await groupRow(g.groupId)).toMatchObject({ members: 2, waiting: 2 });
    // Recount twice: same riders kept, same first_matched_at.
    clock.now = new Date(clock.now.getTime() + 60_000);
    await sql`UPDATE rider_groups SET recount_state = 'requested' WHERE group_id = ${g.groupId}`.execute(database.db);
    await recount();
    expect(await membersOf(g.groupId)).toEqual(first);
    // The waiting list API, by position.
    const waiting = await call(app, "GET", `/admin/rider-groups/${g.groupId}/riders?state=waiting`, superH);
    expect(waiting.json().items.map((x: { riderId: string; position: number }) => [x.riderId, x.position])).toEqual([["rdr_m001", 3], ["rdr_m002", 4]]);
    // A member stops matching: the first waiting rider enters.
    await sql`UPDATE riders SET rating_sum = 30 WHERE rider_id = 'rdr_m003'`.execute(database.db);
    await call(app, "POST", `/admin/rider-groups/${g.groupId}/recount`, superH);
    await recount();
    expect((await membersOf(g.groupId)).map((m) => [m.rider_id, m.state])).toEqual([["rdr_m004", "member"], ["rdr_m001", "member"], ["rdr_m002", "waiting"]]);
  });

  it("recount_now_and_nightly: the timer runs a Recount now; the nightly request only with the switch on (ships OFF)", async () => {
    expect(HOUSEKEEPING_KINDS).toContain(RIDER_GROUP_RECOUNT);
    const g = (await create({ name: "Nightly", rules: [{ key: "joined_days_ago", op: "gte", value: 0 }] })).json();
    const timer = await sql<{ due_at: Date }>`SELECT due_at FROM timers WHERE kind = ${RIDER_GROUP_RECOUNT} AND ref_id = 'all'`.execute(database.db);
    expect(timer.rows[0]!.due_at.getTime()).toBeLessThanOrEqual(clock.now.getTime());
    await database.db.transaction().execute((trx) => housekeepingHandlers[RIDER_GROUP_RECOUNT]!(trx, { timerId: "t", kind: RIDER_GROUP_RECOUNT, refId: "all", dueAt: clock.now, payload: {}, attempts: 0, firedAt: clock.now }));
    const done = await groupRow(g.groupId);
    expect(done.recount_state).toBe("idle");
    expect(done.last_counted_at?.toISOString()).toBe(clock.now.toISOString());
    // Nightly at 03:00 Stockholm (02:00Z in December): nothing while off.
    const night = new Date("2026-12-11T02:10:00Z");
    expect((await call(app, "GET", "/admin/rider-groups/settings", viewerH)).json()).toEqual({ nightlyRecountOn: false, recountHourLocal: 3, runSeconds: 60, version: 1 });
    await riderGroupRecountTick(database.db, night, 5000);
    expect((await groupRow(g.groupId)).last_counted_at?.toISOString()).toBe(clock.now.toISOString());
    const on = await call(app, "PUT", "/admin/rider-groups/settings", superH, { expectedVersion: 1, nightlyRecountOn: true });
    expect(on.json().nightlyRecountOn).toBe(true);
    await riderGroupRecountTick(database.db, new Date("2026-12-11T05:10:00Z"), 5000);
    expect((await groupRow(g.groupId)).last_counted_at?.toISOString()).toBe(clock.now.toISOString());
    await riderGroupRecountTick(database.db, night, 5000);
    expect((await groupRow(g.groupId)).last_counted_at?.toISOString()).toBe(night.toISOString());
    await call(app, "PUT", "/admin/rider-groups/settings", superH, { expectedVersion: 2, nightlyRecountOn: false });
  });

  it("bounded_recount_10k_riders: batches of 1000, a run that hits its limit stops (partial) and the next run goes on", async () => {
    await sql`INSERT INTO riders (rider_id, phone, first_name, created_at)
      SELECT 'rdr_k' || lpad(n::text, 6, '0'), '+4679' || lpad(n::text, 7, '0'), 'K', ${ago(40)} FROM generate_series(1, 10000) n`.execute(database.db);
    const g = (await create({ name: "Big", rules: [{ key: "joined_days_ago", op: "gte", value: 30 }, { key: "rides", op: "lte", value: 0, periodDays: 90 }] })).json();
    await sql`UPDATE rider_groups SET recount_state = 'idle' WHERE group_id <> ${g.groupId}`.execute(database.db);
    let batches = 0;
    const started = Date.now();
    expect(await runRecount(database.db, clock.now, { shouldStop: () => batches++ >= 3 })).toBe(true);
    expect(await groupRow(g.groupId)).toMatchObject({ recount_state: "partial", members: 0 });
    expect((await groupRow(g.groupId)).recount_riders_read).toBeGreaterThanOrEqual(3000);
    expect(await runRecount(database.db, clock.now)).toBe(false);
    const row = await groupRow(g.groupId);
    expect(row.recount_state).toBe("idle");
    expect(row.members).toBeGreaterThanOrEqual(10_000);
    expect(Date.now() - started).toBeLessThan(30_000);
  });

  it("preview: too broad, 6th a minute is 429, names only with riders.viewSensitive", async () => {
    const tooBroad = await call(app, "POST", "/admin/rider-groups/preview", superH, { country: "SE", rules: [] });
    expect(tooBroad.statusCode).toBe(400);
    expect(tooBroad.json().reason).toBe("group_too_broad");
    const body = { country: "SE", rules: GOLD };
    for (let i = 0; i < 4; i += 1) expect((await call(app, "POST", "/admin/rider-groups/preview", superH, body)).statusCode).toBe(200);
    const sixth = await call(app, "POST", "/admin/rider-groups/preview", superH, body);
    expect(sixth.statusCode).toBe(429);
    expect(sixth.json().reason).toBe("preview_rate_limited");
    // An admin with riders.promotions but without riders.viewSensitive (the "marketing" case of fix 5): counts, no names.
    await sql`DELETE FROM rider_group_preview_hits`.execute(database.db);
    const { previewGroup } = await import("../../src/riders/groups/service.js");
    const marketing = { actor: "admin" as const, subjectId: "adm_mkt", sessionId: "s", zones: ["*"], perms: ["riders.read", "riders.promotions"] };
    const counts = await previewGroup(database.db, marketing, body, clock.now);
    expect(counts.matches).toBeGreaterThan(0);
    expect(counts).not.toHaveProperty("examples");
    const support = { ...marketing, perms: [...marketing.perms, "riders.viewSensitive"] };
    expect((await previewGroup(database.db, { ...support, subjectId: "adm_sup" }, body, clock.now)).examples?.length).toBeGreaterThan(0);
  });

  it("preview over its time limit is too broad, not a 500", async () => {
    const { previewGroup } = await import("../../src/riders/groups/service.js");
    const who = { actor: "admin" as const, subjectId: "adm_slow", sessionId: "s", zones: ["*"], perms: ["riders.promotions"] };
    await expect(previewGroup(database.db, who, { country: "SE", rules: [{ key: "days_without_ride", op: "gte", value: 0 }] }, clock.now, 1)).rejects.toMatchObject({ options: { reason: "group_too_broad" } });
  });

  it("archive_not_delete; delete used group -> 409 with the promotion names; audit_rider_group_edit", async () => {
    const g = (await create({ name: "To archive", rules: [{ key: "rides", op: "gte", value: 1 }] })).json();
    const edited = await call(app, "PUT", `/admin/rider-groups/${g.groupId}`, superH, { expectedVersion: 1, name: "Renamed" });
    expect(edited.json()).toMatchObject({ name: "Renamed", version: 2 });
    await sql`INSERT INTO rider_group_uses (group_id, promotion_id, promotion_name, active) VALUES (${g.groupId}, 'prm_1', 'Winter 20%', true)`.execute(database.db);
    const used = await call(app, "DELETE", `/admin/rider-groups/${g.groupId}?expectedVersion=2`, superH);
    expect(used.statusCode).toBe(409);
    expect(used.json()).toMatchObject({ reason: "group_in_use", details: ["Winter 20%"] });
    const rules = await call(app, "PUT", `/admin/rider-groups/${g.groupId}`, superH, { expectedVersion: 2, rules: [{ key: "rides", op: "gte", value: 2 }] });
    expect(rules.json().reason).toBe("group_in_use");
    await sql`UPDATE rider_group_uses SET active = false WHERE group_id = ${g.groupId}`.execute(database.db);
    const archived = await call(app, "DELETE", `/admin/rider-groups/${g.groupId}?expectedVersion=2`, superH);
    expect(archived.statusCode).toBe(200);
    expect(archived.json()).toMatchObject({ status: "archived", members: 0 });
    expect((await sql`SELECT 1 FROM rider_groups WHERE group_id = ${g.groupId}`.execute(database.db)).rows).toHaveLength(1);
    const list = await call(app, "GET", "/admin/rider-groups?country=SE", superH);
    expect(list.json().items.map((x: { groupId: string }) => x.groupId)).not.toContain(g.groupId);
    const all = await call(app, "GET", "/admin/rider-groups?country=SE&includeArchived=true", superH);
    expect(all.json().items.map((x: { groupId: string }) => x.groupId)).toContain(g.groupId);
    const again = await call(app, "PUT", `/admin/rider-groups/${g.groupId}`, superH, { expectedVersion: 3, name: "x" });
    expect(again.json().reason).toBe("group_archived");
    const audit = (await sql<{ action: string; detail: unknown }>`SELECT action, detail FROM admin_audit WHERE target_id = ${g.groupId} ORDER BY at`.execute(database.db)).rows;
    expect(audit.map((a) => a.action)).toEqual(["rider_group.create", "rider_group.update", "rider_group.archive"]);
    expect(JSON.stringify(audit)).not.toMatch(/rdr_/);
  });

  it("privacy: account erasure leaves 0 member rows; rider ids from groups are never logged", async () => {
    const logged: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); }));
    const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => { logged.push(String(chunk)); return true; });
    await rider("rdr_e001", { phone: "+46701112233", rating: [50, 10] });
    for (let i = 0; i < 3; i += 1) await ride("rdr_e001", { daysAgo: 2 + i });
    const g = (await create({ name: "Erase", rules: GOLD })).json();
    await recount();
    out.mockRestore();
    for (const s of spies) s.mockRestore();
    expect((await membersOf(g.groupId)).map((m) => m.rider_id)).toContain("rdr_e001");
    expect(logged.join("\n")).not.toContain("rdr_e001");
    await sql`UPDATE riders SET deletion_requested_at = ${ago(40)} WHERE rider_id = 'rdr_e001'`.execute(database.db);
    await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 9, document: JSON.stringify({ country: "SE", accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } }), published_at: clock.now, published_by: null }).execute();
    await eraseDueAccounts(database.db, clock.now);
    expect((await sql`SELECT 1 FROM rider_group_members WHERE rider_id = 'rdr_e001'`.execute(database.db)).rows).toHaveLength(0);
  });
  it("buildApp mounts the routes: 401 with no token, 403 with a rider token, 403 without the permission, 200 for super", async () => {
    const noRead = ADMIN_ROLES.find((r) => !permissionsOf(r).includes("riders.read"))!;
    const noPromo = ADMIN_ROLES.find((r) => permissionsOf(r).includes("riders.read") && !permissionsOf(r).includes("riders.promotions"))!;
    expect(noRead).toBeDefined();
    expect(noPromo).toBeDefined();
    const riderH = (await signIn(app, "+46701740605", "rider")).headers;
    const noReadH = (await adminSession(app, database.db, noRead, { now: clock.now })).headers;
    const noPromoH = (await adminSession(app, database.db, noPromo, { now: clock.now })).headers;
    expect((await call(app, "GET", "/admin/rider-groups?country=SE", {})).statusCode).toBe(401);
    expect((await call(app, "GET", "/admin/rider-groups?country=SE", riderH)).statusCode).toBe(403);
    expect((await call(app, "GET", "/admin/rider-groups?country=SE", noReadH)).statusCode).toBe(403);
    expect((await call(app, "GET", "/admin/rider-groups/settings", noReadH)).statusCode).toBe(403);
    // riders.read is enough to read, never to write.
    expect((await call(app, "GET", "/admin/rider-groups?country=SE", noPromoH)).statusCode).toBe(200);
    expect((await create({ name: "No promo" }, noPromoH)).statusCode).toBe(403);
    expect((await call(app, "POST", "/admin/rider-groups/preview", noPromoH, { country: "SE", rules: GOLD })).statusCode).toBe(403);
    expect((await call(app, "PUT", "/admin/rider-groups/settings", noPromoH, { expectedVersion: 1, nightlyRecountOn: false })).statusCode).toBe(403);
    expect((await call(app, "GET", "/admin/rider-groups?country=SE", superH)).statusCode).toBe(200);
  });

  it("recount_state 'requested' set from outside (another server copy, a promotion start) is picked up by the rider_group_recount tick", async () => {
    // L-FLAKY-RIDER-GROUPS-TEST: the tick's run budget (settings.runSeconds) reads the wall clock (Date.now), and this
    // test used to match all 10k+ riders left by bounded_recount_10k_riders, so two full recounts on a loaded CI runner
    // could pass the 20 s test timeout. The wall clock is held still here (the budget never trips by chance) and the
    // rule matches only this test's rider (the recount still reads every rider, but writes one hit, not 10k).
    const wall = Date.now();
    const frozen = vi.spyOn(Date, "now").mockReturnValue(wall);
    try {
      const made = await create({ name: "Outside ask", rules: [{ key: "language", op: "in", value: ["en"] }] });
      expect(made.statusCode, made.body).toBe(201);
      const g = made.json();
      await riderGroupRecountTick(database.db, clock.now, 5000);
      const before = await groupRow(g.groupId);
      expect(before.recount_state).toBe("idle");
      await rider("rdr_o001", { language: "en" });
      clock.now = new Date(clock.now.getTime() + 60_000);
      await sql`UPDATE rider_groups SET recount_state = 'requested' WHERE group_id = ${g.groupId}`.execute(database.db);
      expect(await riderGroupRecountTick(database.db, clock.now, 5000)).toBe(0);
      const after = await groupRow(g.groupId);
      expect(after.recount_state).toBe("idle");
      expect(after.last_counted_at?.toISOString()).toBe(clock.now.toISOString());
      expect((await membersOf(g.groupId)).map((m) => m.rider_id)).toEqual(["rdr_o001"]);
    } finally {
      frozen.mockRestore();
    }
  });

  it("promotions_used counts the rider's counted promotion discounts in the period (promotion_holds); held, released or older ones count 0", async () => {
    const { checkRules, matchSql } = await import("../../src/riders/groups/rules.js");
    await rider("rdr_u001");
    await rider("rdr_u002");
    const hold = (id: string, riderId: string, state: string, settledDaysAgo: number | null) => sql`INSERT INTO promotion_holds
      (hold_id, source_type, source_id, rider_id, quote_id, currency, percent_off, cap_minor, amount_minor, state, expires_at, created_at, settled_at)
      VALUES (${id}, 'promotion', 'prm_x', ${riderId}, ${"quo_" + id}, 'SEK', 20, 5000, 2000, ${state}, ${ago(0)}, ${ago(40)}, ${settledDaysAgo === null ? null : ago(settledDaysAgo)})`.execute(database.db);
    await hold("phd_1", "rdr_u001", "counted", 2);
    await hold("phd_2", "rdr_u001", "counted", 45);
    await hold("phd_3", "rdr_u002", "held", null);
    await hold("phd_4", "rdr_u002", "released", 3);
    const used = async (riderId: string, value: number, periodDays?: number) => {
      const where = matchSql("SE", checkRules([{ key: "promotions_used", op: "eq", value, ...(periodDays ? { periodDays } : {}) }], true), { now: clock.now, currency: "SEK" });
      return (await sql<{ n: number }>`SELECT count(*)::int AS n FROM riders r WHERE r.rider_id = ${riderId} AND ${where}`.execute(database.db)).rows[0]!.n === 1;
    };
    expect(await used("rdr_u001", 1, 30)).toBe(true);
    expect(await used("rdr_u001", 2)).toBe(true);
    expect(await used("rdr_u002", 0, 30)).toBe(true);
    expect(await used("rdr_u002", 0)).toBe(true);
  });

  it("rider_group_uses: active=true blocks rule edits, maxRiders and archive (409 group_in_use with names); active=false blocks nothing", async () => {
    const g = (await create({ name: "Uses", rules: [{ key: "rides", op: "gte", value: 1 }] })).json();
    await sql`INSERT INTO rider_group_uses (group_id, promotion_id, promotion_name, active) VALUES (${g.groupId}, 'prm_a', 'Spring 10%', true), (${g.groupId}, 'prm_b', 'Old one', false)`.execute(database.db);
    for (const body of [{ rules: [{ key: "rides", op: "gte", value: 2 }] }, { maxRiders: 10 }]) {
      const res = await call(app, "PUT", `/admin/rider-groups/${g.groupId}`, superH, { expectedVersion: 1, ...body });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ reason: "group_in_use", details: ["Spring 10%"] });
    }
    const del = await call(app, "DELETE", `/admin/rider-groups/${g.groupId}?expectedVersion=1`, superH);
    expect(del.json()).toMatchObject({ reason: "group_in_use", details: ["Spring 10%"] });
    await sql`UPDATE rider_group_uses SET active = false WHERE group_id = ${g.groupId}`.execute(database.db);
    const edit = await call(app, "PUT", `/admin/rider-groups/${g.groupId}`, superH, { expectedVersion: 1, rules: [{ key: "rides", op: "gte", value: 2 }], maxRiders: 10 });
    expect(edit.statusCode).toBe(200);
    expect(edit.json()).toMatchObject({ version: 2, maxRiders: 10 });
    expect((await call(app, "DELETE", `/admin/rider-groups/${g.groupId}?expectedVersion=2`, superH)).statusCode).toBe(200);
  });
});
