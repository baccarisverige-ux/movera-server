import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "kysely";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json } from "../e2e/harness.js";
// Set-up only: the driver's bank counts as approved, so "Mark as paid" reaches its own checks.
vi.mock("../../src/drivers/bankApproved.js", () => import("../support/bankApproved.js"));

/** A driver without a zone follows the all-zones rule: his money and bank pages belong to admins of every zone. */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let owner: Admin;
let all: Admin; // finance, every zone
let french: Admin;
let swedish: Admin;
let swedish2: Admin;
let frenchSuper: Admin;
let driver: Driver;
let home: string[];
let frenchZones: string[];
type Answer = { status: number; body: Json };
const db = () => sim.database.db;
const answer = (r: Answer) => ({ status: r.status, reason: r.body?.["reason"] ?? null });
const OUT = { status: 403, reason: "zone_out_of_scope" };
const adminId = async (a: Admin): Promise<string> => (await a.get("/admin/auth/me")).body["adminId"];
const SEK = (amountMinor: number) => ({ amountMinor, currency: "SEK" });

const zone = (zones: string[]) => db().updateTable("drivers").set({ zone_ids: zones }).where("driver_id", "=", driver.id).execute();
const limit = async (on: boolean) => {
  await db().deleteFrom("admin_approval_settings").execute();
  await db().insertInto("admin_approval_settings").values({ id: 1, on_switch: on, max_minor: JSON.stringify({ SEK: 200_000 }), updated_at: sim.clock.now }).execute();
};
const adjust = (a: Admin, amountMinor: number, type = "bonus") => a.post(`/admin/drivers/${driver.id}/payout-adjustments`, { type, amount: SEK(amountMinor), reason: `test ${amountMinor}`, approvalAware: true });
const byHand = (a: Admin) => a.post("/admin/payouts", { driverId: driver.id, from: new Date(sim.clock.now.getTime() - 6 * 86_400_000).toISOString(), to: sim.clock.now.toISOString(), approvalAware: true });
const hold = (a: Admin, held: boolean) => a.post(`/admin/drivers/${driver.id}/payout-hold`, { held, reason: "check" });
const paid = (a: Admin, id: string) => a.post(`/admin/payouts/${id}/paid`, { note: "paid" });
const decide = (a: Admin, id: string, what: "approve" | "reject") => a.post(`/admin/approvals/${id}/${what}`, {});
const sees = async (a: Admin) => ((await a.get("/admin/approvals?limit=100")).body["items"] as Json[]).map((x) => x["approvalId"]);
const payoutIds = async (a: Admin) => ((await a.get(`/admin/payouts?driverId=${driver.id}`)).body["items"] as Json[]).map((x) => x["payoutId"]);

/** Everything a money road could write about him. */
const state = async () => ({
  driver: await db().selectFrom("drivers").select(["payout_hold_at", "payout_hold_reason", "version"]).where("driver_id", "=", driver.id).execute(),
  entries: await db().selectFrom("earnings_entries").selectAll().where("driver_id", "=", driver.id).orderBy("entry_id").execute(),
  payouts: await db().selectFrom("payouts").selectAll().where("driver_id", "=", driver.id).orderBy("payout_id").execute(),
  adjustments: await db().selectFrom("payout_adjustments").selectAll().where("driver_id", "=", driver.id).orderBy("adjustment_id").execute(),
  approvals: await db().selectFrom("approvals").selectAll().orderBy("approval_id").execute(),
  audits: (await sql<{ n: string }>`SELECT count(*) AS n FROM admin_audit`.execute(db())).rows[0]!.n,
});
async function refused(call: () => Promise<Answer>) {
  const before = await state();
  expect(answer(await call())).toEqual(OUT);
  expect(await state()).toEqual(before);
}
/** One payout of 50 000 by the all-zones admin. */
async function payout(): Promise<string> {
  expect((await adjust(all, 50_000)).status).toBe(201);
  await sim.advance(5);
  const made = await byHand(all);
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body["payoutId"];
}
async function waiting(by: Admin = all, amount = 500_000): Promise<string> {
  await limit(true);
  const asked = await adjust(by, amount);
  expect(asked.status, JSON.stringify(asked.body)).toBe(202);
  return asked.body["approvalId"];
}

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, env: { BANK_DETAILS_KEYS: randomBytes(32).toString("base64"), BANK_DETAILS_HASH_KEY: randomBytes(32).toString("base64") } });
  const zonesOf = async (country: string) => (await db().selectFrom("zones").select("zone_id").where("country", "=", country).execute()).map((z) => z.zone_id);
  const [fr, se] = [await zonesOf("FR"), await zonesOf("SE")];
  frenchZones = fr;
  owner = await sim.owner();
  all = await sim.admin("finance");
  french = await sim.admin("finance", fr);
  swedish = await sim.admin("finance", se);
  swedish2 = await sim.admin("finance", se);
  frenchSuper = await sim.admin("super", fr);
  driver = await sim.driver(0, PLACES.nearSergels);
  home = (await db().selectFrom("drivers").select("zone_ids").where("driver_id", "=", driver.id).executeTakeFirstOrThrow()).zone_ids;
  expect(se).toContain(home[0]);
});
afterAll(async () => { await sim.stop(); await osrm.close(); });
beforeEach(async () => {
  await db().deleteFrom("approvals").execute();
  await db().deleteFrom("payout_adjustments").execute();
  await db().deleteFrom("earnings_entries").execute();
  await db().deleteFrom("payouts").execute();
  await db().updateTable("drivers").set({ payout_hold_at: null, payout_hold_reason: null, payout_hold_by: null }).execute();
  await limit(false);
  await zone([]);
});

describe("N1 an admin of one country and a driver without a zone", () => {
  const roads: Array<[string, (a: Admin) => Promise<Answer>]> = [
    ["add money", (a) => adjust(a, 1000)],
    ["take money", (a) => adjust(a, -1000, "correction")],
    ["the waiting adjustments", (a) => a.get(`/admin/drivers/${driver.id}/payout-adjustments`)],
    ["a payout by hand", (a) => byHand(a)],
    ["pause the payouts", (a) => hold(a, true)],
    ["driver paid Movera", (a) => a.post(`/admin/drivers/${driver.id}/paid-movera`, { expectedOwed: SEK(1000), amount: SEK(1000), reason: "cash" })],
    ["the bank details", (a) => a.get(`/admin/drivers/${driver.id}/bank-details`)],
  ];
  for (const [name, call] of roads) {
    it(`${name}: refused, nothing written`, async () => {
      expect((await adjust(all, 50_000)).status).toBe(201);
      await sim.advance(5);
      for (const a of [french, swedish]) await refused(() => call(a));
    });
  }
  it("over the maximum: refused too, no request is filed", async () => {
    expect((await adjust(all, 500_000)).status).toBe(201);
    await sim.advance(5);
    await limit(true);
    for (const a of [french, swedish]) {
      await refused(() => adjust(a, 500_000));
      await refused(() => byHand(a));
    }
  });
  it("a payout already made: not read, not marked as paid, not in his list", async () => {
    const id = await payout();
    for (const a of [french, swedish]) {
      expect((await a.get(`/admin/payouts/${id}`)).status).toBe(404);
      expect(await payoutIds(a)).toEqual([]);
      await refused(() => paid(a, id));
    }
  });
  it("release a pause: refused", async () => {
    expect((await hold(all, true)).status).toBe(200);
    for (const a of [french, swedish]) await refused(() => hold(a, false));
  });
  it("the bank review, its decision and the full number, for a limited super admin", async () => {
    await refused(() => frenchSuper.get(`/admin/drivers/${driver.id}/bank-details/review`));
    await refused(() => frenchSuper.post(`/admin/drivers/${driver.id}/bank/review`, { decision: "rejected", note: "x" }));
    await refused(() => frenchSuper.post(`/admin/drivers/${driver.id}/bank-details/reveal`, { reason: "check it", code: "000000" }));
  });
});

it("N2 the all-zones admin does all of it as before, with the same figures", async () => {
  expect((await adjust(all, 50_000)).body["amount"]).toEqual(SEK(50_000));
  expect(((await all.get(`/admin/drivers/${driver.id}/payout-adjustments`)).body["items"] as Json[]).map((x) => x["amount"])).toEqual([SEK(50_000)]);
  expect((await all.get(`/admin/drivers/${driver.id}/bank-details`)).status).toBe(200);
  expect((await owner.get(`/admin/drivers/${driver.id}/bank-details/review`)).status).toBe(200);
  for (const held of [true, false]) expect((await hold(all, held)).status).toBe(200);
  await sim.advance(5);
  const made = await byHand(all);
  expect([made.status, made.body["amount"], made.body["status"]]).toEqual([201, SEK(50_000), "pending"]);
  expect(await payoutIds(all)).toEqual([made.body["payoutId"]]);
  const done = await paid(all, made.body["payoutId"]);
  expect([done.status, done.body["amount"], done.body["status"]]).toEqual([200, SEK(50_000), "paid"]);
});

it("N3 a driver with a zone: his zone's admins act, another country's do not, as before", async () => {
  await zone(home);
  for (const call of [() => adjust(french, 1000), () => hold(french, true), () => french.get(`/admin/drivers/${driver.id}/bank-details`), () => french.get(`/admin/drivers/${driver.id}/payout-adjustments`), () => byHand(french)]) await refused(call);
  expect((await adjust(swedish, 50_000)).status).toBe(201);
  expect((await swedish.get(`/admin/drivers/${driver.id}/bank-details`)).status).toBe(200);
  for (const held of [true, false]) expect((await hold(swedish, held)).status).toBe(200);
  await sim.advance(5);
  const made = await byHand(swedish);
  expect([made.status, made.body["amount"]]).toEqual([201, SEK(50_000)]);
  await refused(() => paid(french, made.body["payoutId"]));
  expect((await paid(swedish, made.body["payoutId"])).body["status"]).toBe("paid");
  const id = await waiting(swedish);
  expect(await sees(french)).not.toContain(id);
  expect(await sees(swedish2)).toContain(id);
  for (const what of ["approve", "reject"] as const) await refused(() => decide(french, id, what));
  expect((await decide(swedish2, id, "approve")).body["status"]).toBe("approved");
});

describe("a waiting request about a driver without a zone", () => {
  it("N4 an admin of one country neither sees nor decides it; the all-zones admin does", async () => {
    for (const [what, status] of [["approve", "approved"], ["reject", "rejected"]] as const) {
      const id = await waiting(owner, what === "approve" ? 500_000 : 600_000);
      for (const a of [french, swedish]) {
        expect(await sees(a)).not.toContain(id);
        for (const w of ["approve", "reject"] as const) await refused(() => decide(a, id, w));
      }
      expect(await sees(all)).toContain(id);
      expect((await decide(all, id, what)).body["status"]).toBe(status);
      for (const a of [french, swedish]) {
        expect(await sees(a)).not.toContain(id); // also when it is decided
        await refused(() => decide(a, id, "reject"));
      }
    }
  });
  it("N4 a payout by hand that waits: the same", async () => {
    expect((await adjust(all, 500_000)).status).toBe(201);
    await sim.advance(5);
    await limit(true);
    const asked = await byHand(owner);
    expect(asked.status).toBe(202);
    const id = asked.body["approvalId"] as string;
    for (const a of [french, swedish]) {
      expect(await sees(a)).not.toContain(id);
      for (const w of ["approve", "reject"] as const) await refused(() => decide(a, id, w));
    }
    expect(await sees(all)).toContain(id);
    expect((await decide(all, id, "reject")).body["status"]).toBe("rejected");
  });
  it("N5 asked by an admin of one country before this rule: he sees it and cannot decide it, his colleague neither; the all-zones admin decides and the money is right", async () => {
    // As it was stored before: filed while it was allowed, with his own zones in the request and no zone on it.
    await zone(home);
    const id = await waiting(swedish);
    await zone([]);
    await db().updateTable("approvals").set({ zone_id: null }).where("approval_id", "=", id).execute();
    expect(await sees(swedish)).toContain(id);
    expect(await sees(swedish2)).not.toContain(id);
    for (const w of ["approve", "reject"] as const) {
      expect(answer(await decide(swedish, id, w))).toEqual({ status: 403, reason: "own_request" });
      await refused(() => decide(swedish2, id, w));
    }
    const done = await decide(all, id, "approve");
    expect([done.status, done.body["status"]], JSON.stringify(done.body)).toEqual([200, "approved"]);
    expect((await state()).entries.map((e) => Number(e.amount_minor))).toEqual([500_000]);
    // The audit names both: who asked (the adjustment itself) and who decided.
    const audits = await db().selectFrom("admin_audit").select(["action", "admin_id", "detail"]).where("target_id", "=", driver.id).orderBy("at", "desc").execute();
    const [asker, decider] = [await adminId(swedish), await adminId(all)];
    expect(audits.find((x) => x.action === "money.payout_adjustment.approved" && JSON.stringify(x.detail).includes(id))?.admin_id).toBe(decider);
    expect((await state()).adjustments.map((x) => x.created_by)).toEqual([asker]);
  });
  it("N5 once he has a zone the request runs with the asker's zones again, whoever decides", async () => {
    const id = await waiting(all);
    // Stored as if an admin of France had asked while the driver had no zone.
    await db().updateTable("approvals").set({ requested_by: await adminId(french), payload: sql`jsonb_set(payload::jsonb, '{_requester,zones}', ${JSON.stringify(frenchZones)}::jsonb)` as never }).where("approval_id", "=", id).execute();
    await zone(home);
    for (const a of [swedish, all]) await refused(() => decide(a, id, "approve"));
    expect((await decide(swedish, id, "reject")).body["status"]).toBe("rejected");
  });
});

it("N3, the one changed answer: a payout by hand over the maximum for a driver of another country is refused, as it is under it", async () => {
  await zone(home);
  expect((await adjust(all, 500_000)).status).toBe(201);
  await sim.advance(5);
  await limit(true);
  await refused(() => byHand(french));
  expect((await byHand(swedish)).status).toBe(202);
});

it("a waiting wallet credit of a rider without a zone: the all-zones admins and who asked", async () => {
  const rider = await sim.rider(0);
  await db().updateTable("riders").set({ last_seen_zone_id: null }).where("rider_id", "=", rider.id).execute();
  await limit(true);
  const { version } = await db().selectFrom("riders").select("version").where("rider_id", "=", rider.id).executeTakeFirstOrThrow();
  const asked = await owner.post(`/admin/riders/${rider.id}/wallet-credit`, { expectedVersion: version, amount: SEK(500_000), reason: "goodwill", approvalAware: true });
  expect(asked.status, JSON.stringify(asked.body)).toBe(202);
  const id = asked.body["approvalId"] as string;
  expect((await db().selectFrom("approvals").select("zone_id").where("approval_id", "=", id).executeTakeFirstOrThrow()).zone_id).toBeNull();
  for (const a of [french, swedish]) {
    expect(await sees(a)).not.toContain(id);
    for (const w of ["approve", "reject"] as const) await refused(() => decide(a, id, w));
  }
  for (const a of [owner, all]) expect(await sees(a)).toContain(id);
  expect((await decide(all, id, "reject")).body["status"]).toBe("rejected");
});

it("N6 he gets his zone later: its admins act from then, and what was made before is shown to them", async () => {
  const id = await payout();
  const asked = await waiting(all);
  expect(await sees(swedish)).not.toContain(asked);
  await zone(home);
  expect(await payoutIds(swedish)).toEqual([id]);
  expect((await swedish.get(`/admin/payouts/${id}`)).body["amount"]).toEqual(SEK(50_000));
  expect(await payoutIds(french)).toEqual([]);
  await refused(() => paid(french, id));
  expect((await paid(swedish, id)).body["status"]).toBe("paid");
  expect(await sees(french)).not.toContain(asked);
  await refused(() => decide(french, asked, "approve"));
  expect(await sees(swedish)).toContain(asked);
  expect((await decide(swedish, asked, "approve")).body["status"]).toBe("approved");
});
