import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { makePayouts } from "../../src/admin/payouts.js";
import { base32Decode, totpCode, totpStep } from "../../src/admin/totp.js";
import { fakeOsrm, PLACES, Sim, until, type Admin, type Driver, type Json } from "../e2e/harness.js";

/** The approval of a payout run counts the payouts the list shows: one without a zone goes by its driver's first zone. */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let owner: Admin;
let all: Admin; // finance, every zone
let swedish: Admin;
let french: Admin;
let driver: Driver;
let other: Driver; // has his Swedish zone all the time
let home: string[];
let end: Date;
const db = () => sim.database.db;
const SEK = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const limit = async (on: boolean) => {
  await db().deleteFrom("admin_approval_settings").execute();
  await db().insertInto("admin_approval_settings").values({ id: 1, on_switch: on, max_minor: JSON.stringify({ SEK: 200_000 }), updated_at: sim.clock.now }).execute();
};
const place = (zone_ids: string[], country: string | null = "SE") => db().updateTable("drivers").set({ zone_ids, country }).where("driver_id", "=", driver.id).execute();

let n = 0;
/** One weekly payout that waits in the run ending at `end`, made with the zone he has now. */
async function weekly(d: Driver, amountMinor: number): Promise<string> {
  await db().insertInto("earnings_entries").values({ entry_id: `ern_runzone_${n++}`, driver_id: d.id, trip_id: null, kind: "adjustment", currency: "SEK", amount_minor: amountMinor, gross_minor: null, commission_minor: null, cash_minor: null, at: new Date(end.getTime() - 3_600_000) }).execute();
  const made = await db().transaction().execute((trx) => makePayouts(trx, { driverId: d.id, from: new Date(end.getTime() - 7 * 86_400_000), to: end, source: "weekly", by: null, waitForApproval: true }, sim.clock.now));
  expect(made.length).toBe(1);
  return made[0]!.payout_id;
}
/** The run as the admin page builds its card: from the payouts in his list that wait. */
async function card(a: Admin, query = "") {
  const rows = ((await a.get(`/admin/payouts?limit=100${query}`)).body["items"] as Json[]).filter((p) => p["status"] === "pending_approval" && p["periodEnd"] === end.toISOString());
  return { ids: rows.map((p) => String(p["payoutId"])).sort(), count: rows.length, total: rows.reduce((s, p) => s + Number(p["amount"]["amountMinor"]), 0) };
}
const approve = (a: Admin, seen: { count: number; total: number }, country = "SE", more: Json = {}) => a.post("/admin/payouts/runs/approve", { country, periodEnd: end.toISOString(), reason: "weekly", expectedCount: seen.count, expectedTotal: [SEK(seen.total)], approvalAware: true, ...more });
const answer = (r: { status: number; body: Json }) => ({ status: r.status, reason: r.body?.["reason"] ?? null });
const OUT = { status: 403, reason: "zone_out_of_scope" };
const waiting = async () => (await db().selectFrom("payouts").select("payout_id").where("status", "=", "pending_approval").orderBy("payout_id").execute()).map((p) => p.payout_id);

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  const zonesOf = async (country: string) => (await db().selectFrom("zones").select("zone_id").where("country", "=", country).execute()).map((z) => z.zone_id);
  owner = await sim.owner();
  all = await sim.admin("finance");
  french = await sim.admin("finance", await zonesOf("FR"));
  swedish = await sim.admin("finance", await zonesOf("SE"));
  driver = await sim.driver(0, PLACES.nearSergels);
  other = await sim.driver(1, PLACES.medborgar);
  home = (await db().selectFrom("drivers").select("zone_ids").where("driver_id", "=", driver.id).executeTakeFirstOrThrow()).zone_ids;
  expect(await zonesOf("SE")).toContain(home[0]);
});
afterAll(async () => { await sim.stop(); await osrm.close(); });
beforeEach(async () => {
  for (const t of ["approvals", "payout_adjustments", "earnings_entries", "payouts"] as const) await db().deleteFrom(t).execute();
  end = new Date(sim.clock.now.getTime() - 1000);
  await limit(false);
  await place([]);
});

it("made while he had no zone, he has his zone now: his country's admin sees it and approves it", async () => {
  const id = await weekly(driver, 50_000);
  await place(home);
  const seen = await card(swedish);
  expect(seen).toEqual({ ids: [id], count: 1, total: 50_000 });
  const done = await approve(swedish, seen);
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  expect(done.body).toMatchObject({ approved: 1, total: [SEK(50_000)] });
  expect(await waiting()).toEqual([]);
});

it("beside another payout of the run: the card and the approval count the same two, for his country's admin and for every zone", async () => {
  for (const [admin, query] of [[swedish, ""], [all, ""], [all, "&country=SE"]] as const) {
    await db().deleteFrom("earnings_entries").execute();
    await db().deleteFrom("payouts").execute();
    await place([]);
    const ids = [await weekly(driver, 50_000), await weekly(other, 7_000)].sort();
    await place(home);
    const seen = await card(admin, query);
    expect(seen).toEqual({ ids, count: 2, total: 57_000 });
    expect(answer(await approve(admin, seen))).toEqual({ status: 200, reason: null });
    expect(await waiting()).toEqual([]);
  }
});

it("the run's country is his zone's country, also when his own country is not set", async () => {
  await weekly(driver, 50_000);
  await place(home, null);
  expect(answer(await approve(swedish, await card(swedish)))).toEqual({ status: 200, reason: null });
});

it("an admin of another country: not in his list, refused, nothing approved", async () => {
  const id = await weekly(driver, 50_000);
  await place(home);
  expect((await card(french)).count).toBe(0);
  expect(answer(await approve(french, { count: 1, total: 50_000 }))).toEqual(OUT);
  expect(await waiting()).toEqual([id]);
});

it("he still has no zone: only the admin of every zone, as before", async () => {
  const id = await weekly(driver, 50_000);
  const mine = await weekly(other, 7_000);
  expect(await card(swedish)).toEqual({ ids: [mine], count: 1, total: 7_000 });
  expect(answer(await approve(swedish, { count: 2, total: 57_000 }))).toEqual({ status: 409, reason: "run_changed" });
  expect(answer(await approve(swedish, { count: 1, total: 7_000 }))).toEqual({ status: 200, reason: null });
  expect(await waiting()).toEqual([id]);
  expect(answer(await approve(swedish, { count: 1, total: 50_000 }))).toEqual(OUT);
  expect(answer(await approve(all, await card(all)))).toEqual({ status: 200, reason: null });
  expect(await waiting()).toEqual([]);
});

it("a payout that has its own zone stays with that zone when the driver moves", async () => {
  await place(home);
  const id = await weekly(driver, 50_000);
  await place([(await db().selectFrom("zones").select("zone_id").where("country", "=", "FR").executeTakeFirstOrThrow()).zone_id], "FR");
  expect(answer(await approve(french, { count: 1, total: 50_000 }))).toEqual(OUT);
  expect(answer(await approve(french, { count: 1, total: 50_000 }, "FR"))).toEqual({ status: 409, reason: "nothing_to_approve" });
  expect((await card(swedish)).ids).toEqual([id]);
  expect(answer(await approve(swedish, { count: 1, total: 50_000 }))).toEqual({ status: 200, reason: null });
});

it("over the maximum the run still waits for an admin of every zone, and then approves the same payouts", async () => {
  await limit(true);
  await weekly(driver, 500_000);
  await place(home);
  const asked = await approve(swedish, await card(swedish));
  expect(asked.status, JSON.stringify(asked.body)).toBe(202);
  const id = String(asked.body["approvalId"]);
  expect(answer(await french.post(`/admin/approvals/${id}/approve`, {}))).toEqual(OUT);
  expect((await all.post(`/admin/approvals/${id}/approve`, {})).body["status"]).toBe("approved");
  expect(await waiting()).toEqual([]);
});

/** The run is checked first, then approved: `joins` lets another payout join it between the two, when no second admin is asked. */
describe("the run changes in the instant it is approved", () => {
  const GATE = 918_274_001;
  async function joins<T>(go: () => Promise<T>, write: () => Promise<unknown>): Promise<T> {
    await sql`CREATE FUNCTION test_run_gate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock_shared(${sql.lit(GATE)}); RETURN NULL; END $$`.execute(db());
    await sql`CREATE TRIGGER test_run_gate BEFORE UPDATE ON payouts FOR EACH STATEMENT EXECUTE FUNCTION test_run_gate()`.execute(db());
    try {
      return await db().connection().execute(async (gate) => {
        await sql`SELECT pg_advisory_lock(${GATE}::bigint)`.execute(gate);
        try {
          const decision = go();
          expect(await until(async () => (await sql<{ n: number }>`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = ${GATE}::bigint AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`.execute(gate)).rows[0]!.n > 0)).toBe(true);
          await write();
          await sql`SELECT pg_advisory_unlock(${GATE}::bigint)`.execute(gate);
          return await decision;
        } finally {
          await sql`SELECT pg_advisory_unlock_all()`.execute(gate);
        }
      });
    } finally {
      await sql`DROP TRIGGER test_run_gate ON payouts`.execute(db());
      await sql`DROP FUNCTION test_run_gate()`.execute(db());
    }
  }
  const audits = async () => Number((await sql<{ n: string }>`SELECT count(*) AS n FROM admin_audit WHERE action LIKE 'money.payout_run%' OR action = 'payout.run_approve'`.execute(db())).rows[0]!.n);
  const fresh = () => ({ country: "SE", periodEnd: end.toISOString(), count: 2, total: [SEK(57_000)] });

  it("another payout joins: refused with the new numbers, nothing approved; those numbers are approved", async () => {
    await place(home);
    const first = await weekly(driver, 50_000);
    const before = await audits();
    let second = "";
    const res = await joins(() => approve(swedish, { count: 1, total: 50_000 }), async () => { second = await weekly(other, 7_000); });
    expect({ ...answer(res), card: res.body["projection"] }).toEqual({ status: 409, reason: "run_changed", card: fresh() });
    expect(await waiting()).toEqual([first, second].sort());
    expect(await audits()).toBe(before);
    expect(answer(await approve(swedish, { count: 2, total: 57_000 }))).toEqual({ status: 200, reason: null });
    expect(await waiting()).toEqual([]);
  });

  it("the only admin who can approve, over the maximum with his code: refused the same way, the code is not used up", async () => {
    const me = (await owner.get("/admin/auth/me")).body["adminId"] as string;
    await db().updateTable("admins").set({ active: false }).where("admin_id", "!=", me).execute();
    const secret = base32Decode(String((await owner.post("/admin/auth/totp/enrol", { password: "a long e2e test password" })).body["secret"]));
    const secondFactor = () => ({ secondFactor: { totpCode: totpCode(secret, totpStep(sim.clock.now)) } });
    expect((await owner.post("/admin/auth/totp/enrol/confirm", { code: secondFactor().secondFactor.totpCode })).status).toBe(200);
    await sim.advance(60);
    await db().updateTable("admin_approval_settings").set({ on_switch: true, max_minor: JSON.stringify({ SEK: 1_000 }) }).execute();
    await place(home);
    await weekly(driver, 50_000);
    const code = secondFactor();
    const res = await joins(() => approve(owner, { count: 1, total: 50_000 }, "SE", code), () => weekly(other, 7_000));
    expect({ ...answer(res), card: res.body["projection"] }).toEqual({ status: 409, reason: "run_changed", card: fresh() });
    expect((await waiting()).length).toBe(2);
    expect(answer(await approve(owner, { count: 2, total: 57_000 }, "SE", code))).toEqual({ status: 200, reason: null });
    expect(await waiting()).toEqual([]);
  });
});
