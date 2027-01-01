import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "kysely";
import { bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { makePayouts } from "../../src/admin/payouts.js";
import { base32Decode, totpCode, totpStep } from "../../src/admin/totp.js";

/**
 * The payout run's second approval follows its own rule (contract adminApproval.partB.actions.payoutRun: no zone, several
 * zones, so only admins of every zone decide it).
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let owner: Admin;
let all: Admin; // finance, every zone
let french: Admin; // finance, France
let swedish: Admin; // finance, Sweden: the run's own country
let rider: Rider;
let driver: Driver;
const db = () => sim.database.db;
const answer = (r: { status: number; body: Json }) => ({ status: r.status, reason: r.body?.["reason"] ?? null });
const OUT = { status: 403, reason: "zone_out_of_scope" };
const decide = (admin: Admin, id: string, what: "approve" | "reject") => admin.post(`/admin/approvals/${id}/${what}`, {});
const sees = async (admin: Admin, query = "") => ((await admin.get(`/admin/approvals?limit=100${query}`)).body["items"] as Json[]).map((a) => a["approvalId"]);

type Run = { periodEnd: string; total: Array<{ amountMinor: number; currency: string }>; count: number; payoutIds: string[] };
async function run(): Promise<Run> {
  const { tripId } = await bookAndAccept(sim, rider, driver);
  await drive(driver, tripId, "in_trip");
  await sim.advance(60);
  await driver.moveTo(PLACES.medborgar);
  expect((await driver.command(tripId, "complete", {})).body["status"]).toBe("completed");
  await driver.moveTo(PLACES.nearSergels);
  const periodEnd = new Date(sim.clock.now.getTime() + 1000);
  await db().transaction().execute((trx) => makePayouts(trx, { driverId: driver.id, from: new Date(periodEnd.getTime() - 7 * 86_400_000), to: periodEnd, source: "weekly", by: null, waitForApproval: true }, periodEnd));
  const rows = await db().selectFrom("payouts").select(["payout_id", "amount_minor"]).where("status", "=", "pending_approval").where("period_end", "=", periodEnd).execute();
  expect(rows.length).toBeGreaterThan(0);
  return { periodEnd: periodEnd.toISOString(), count: rows.length, total: [{ amountMinor: rows.reduce((s, p) => s + Number(p.amount_minor), 0), currency: "SEK" }], payoutIds: rows.map((r) => r.payout_id) };
}
const ask = (admin: Admin, r: Run, o: Json = {}) => admin.post("/admin/payouts/runs/approve", { country: "SE", periodEnd: r.periodEnd, reason: "weekly", expectedCount: r.count, expectedTotal: r.total, approvalAware: true, ...o });
async function waiting(by: Admin = owner): Promise<Run & { id: string }> {
  const r = await run();
  const asked = await ask(by, r);
  expect(asked.status, JSON.stringify(asked.body)).toBe(202);
  return { ...r, id: asked.body["approvalId"] };
}
const payouts = async (r: Run) => db().selectFrom("payouts").select(["payout_id", "status", "amount_minor", "approved_by"]).where("payout_id", "in", r.payoutIds).orderBy("payout_id").execute();
const stored = (id: string) => db().selectFrom("approvals").selectAll().where("approval_id", "=", id).executeTakeFirstOrThrow();
const audits = async () => Number((await sql<{ n: string }>`SELECT count(*) AS n FROM admin_audit`.execute(db())).rows[0]!.n);
/** Refused, and nothing at all was written: the request, the payouts and the audit are as before. */
async function refused(r: Run & { id: string }, call: () => Promise<{ status: number; body: Json }>) {
  const before = [await stored(r.id), await payouts(r), await audits()];
  expect(answer(await call())).toEqual(OUT);
  expect([await stored(r.id), await payouts(r), await audits()]).toEqual(before);
}

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  const zonesOf = async (country: string) => (await db().selectFrom("zones").select("zone_id").where("country", "=", country).execute()).map((z) => z.zone_id);
  owner = await sim.owner();
  all = await sim.admin("finance");
  french = await sim.admin("finance", await zonesOf("FR"));
  swedish = await sim.admin("finance", await zonesOf("SE"));
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
});
afterAll(async () => { await sim.stop(); await osrm.close(); });
beforeEach(async () => {
  await db().updateTable("admins").set({ active: true }).execute();
  await db().deleteFrom("admin_approval_settings").execute();
  await db().insertInto("admin_approval_settings").values({ id: 1, on_switch: true, max_minor: JSON.stringify({ SEK: 100 }), updated_at: sim.clock.now }).execute();
});

describe("a payout run that waits for a second admin", () => {
  for (const [name, admin] of [["N1-N3 an admin of another country", () => french], ["N4 an admin of the run's own country", () => swedish]] as const) {
    it(`${name}: does not see it, cannot approve it, cannot reject it`, async () => {
      const r = await waiting();
      expect(await sees(admin())).not.toContain(r.id);
      expect(await sees(admin(), "&status=pending_approval&targetType=payout")).not.toContain(r.id);
      expect((await admin().get(`/admin/approvals/${r.id}`)).status).toBe(404);
      await refused(r, () => decide(admin(), r.id, "approve"));
      await refused(r, () => decide(admin(), r.id, "reject"));
      expect((await payouts(r)).map((p) => p.status)).toEqual(r.payoutIds.map(() => "pending_approval"));
    });
  }

  it("N5 a second admin of every zone sees it and approves it: the same payouts and amounts go on", async () => {
    const r = await waiting();
    const before = await payouts(r);
    expect(await sees(all)).toContain(r.id);
    expect((await decide(all, r.id, "approve")).body["status"]).toBe("approved");
    expect(await payouts(r)).toEqual(before.map((p) => ({ ...p, status: "pending", approved_by: owner.id })));
  });
  it("N5 and rejects it: the payouts keep waiting", async () => {
    const r = await waiting();
    const before = await payouts(r);
    expect((await decide(all, r.id, "reject")).body["status"]).toBe("rejected");
    expect(await payouts(r)).toEqual(before);
  });
  it("N6 who asked cannot decide it; an asker of the run's own country still sees what he asked", async () => {
    const mine = await waiting();
    for (const what of ["approve", "reject"] as const) expect(answer(await decide(owner, mine.id, what))).toEqual({ status: 403, reason: "own_request" });
    const his = await waiting(swedish);
    expect(await sees(swedish)).toContain(his.id);
    expect(await sees(swedish)).not.toContain(mine.id);
    for (const what of ["approve", "reject"] as const) expect(answer(await decide(swedish, his.id, what))).toEqual({ status: 403, reason: "own_request" });
    expect((await decide(all, his.id, "approve")).body["status"]).toBe("approved");
  });
  it("N7 with no other admin of every zone: the asker's own code runs it at once, as before", async () => {
    await db().updateTable("admins").set({ active: false }).where("admin_id", "not in", [owner.id, french.id, swedish.id]).execute();
    const setup = await owner.post("/admin/auth/totp/enrol", { password: "a long e2e test password" });
    expect(setup.status, JSON.stringify(setup.body)).toBe(200);
    const code = () => totpCode(base32Decode(setup.body["secret"] as string), totpStep(sim.clock.now));
    expect((await owner.post("/admin/auth/totp/enrol/confirm", { code: code() })).status).toBe(200);
    await sim.advance(60);
    const r = await run();
    const done = await ask(owner, r, { secondFactor: { totpCode: code() } });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect((await payouts(r)).map((p) => p.status)).toEqual(r.payoutIds.map(() => "pending"));
  });
  it("N8 a request already stored: the same rule", async () => {
    const r = await waiting();
    const row = await stored(r.id);
    const id = `${r.id}_old`;
    await db().deleteFrom("approvals").where("approval_id", "=", r.id).execute();
    await db().insertInto("approvals").values({ ...row, approval_id: id, payload: JSON.stringify(row.payload), amount_minor: Number(row.amount_minor) }).execute();
    const old = { ...r, id };
    for (const admin of [french, swedish]) {
      expect(await sees(admin)).not.toContain(id);
      await refused(old, () => decide(admin, id, "approve"));
    }
    expect((await decide(all, id, "approve")).status).toBe(200);
  });
  it("N10 both at the same moment, ten rounds: one 200, one 403, one set of payouts", async () => {
    for (let i = 0; i < 10; i++) {
      const r = await waiting();
      const calls = i % 2 === 0 ? [all, french] : [french, all];
      const got = await Promise.all(calls.map((a) => decide(a, r.id, "approve")));
      expect(got[calls.indexOf(all)]!.status).toBe(200);
      expect(answer(got[calls.indexOf(french)]!)).toEqual(OUT);
      expect((await stored(r.id)).decided_by).toBe(all.id);
      expect(Number((await sql<{ n: string }>`SELECT count(*) AS n FROM admin_audit WHERE action = 'payout.run_approve' AND target_id = ${`SE:${r.periodEnd}`}`.execute(db())).rows[0]!.n)).toBe(1);
    }
  }, 120_000);
});
