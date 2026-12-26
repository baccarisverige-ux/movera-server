import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { testWorld } from "../support/world.js";

/**
 * v0.18.320 (contract.json#adminApproval.page), the approvals page: the list (waiting and history) with who asked, why,
 * who decided and the reason of a refusal, only the requests the admin's zones cover and his own; and one request's
 * details for exactly who may decide it, and for who asked.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-11-20T10:00:00Z") };
type Headers = Record<string, string>;
let asker: Headers;
let allZones: Headers;
let z001: Headers;
let dispatcher: Headers;
let support: Headers;
let superAdmin: Headers;
const db = () => database.db;
const REFUSED = [403, "forbidden", "zone_out_of_scope"];
const PERIOD_END = new Date("2026-11-16T07:00:00.000Z");
const SEK = (amountMinor: number) => ({ amountMinor, currency: "SEK" });

const post = (url: string, headers: Headers, payload: object) => app.inject({ method: "POST", url: `/api/v1${url}`, headers: { ...headers, "content-type": "application/json", "idempotency-key": randomUUID() }, payload });
type Json = Record<string, unknown>;
const read = async (url: string, headers: Headers) => {
  const res = await app.inject({ method: "GET", url: `/api/v1${url}`, headers });
  return { status: res.statusCode, body: res.json() as Json };
};
const decide = (approvalId: string, verb: "approve" | "reject", headers: Headers) => post(`/admin/approvals/${approvalId}/${verb}`, headers, verb === "reject" ? { note: "not now" } : {});
let n = 0;
async function driverWithMoney(zones: string[]): Promise<string> {
  const id = await insertDriver(db());
  await db().updateTable("drivers").set({ zone_ids: zones, country: "SE" }).where("driver_id", "=", id).execute();
  await db().insertInto("earnings_entries").values({ entry_id: `ern_aprpage_${++n}`, driver_id: id, trip_id: null, kind: "bonus", currency: "SEK", amount_minor: 5000, gross_minor: null, commission_minor: null, cash_minor: 0, at: new Date("2026-11-04T10:00:00Z") } as never).execute();
  return id;
}
/** A weekly run of one payout in each of the zones, waiting for approval. */
async function run(zones: (string | null)[]): Promise<void> {
  await db().deleteFrom("payouts").where("status", "=", "pending_approval").execute();
  for (const zone of zones) {
    const driver_id = await insertDriver(db());
    await db().updateTable("drivers").set({ country: "SE" }).where("driver_id", "=", driver_id).execute();
    await db().insertInto("payouts").values({ payout_id: `pyt_aprpage_${++n}`, driver_id, zone_id: zone, currency: "SEK", amount_minor: 5000, lines: JSON.stringify([]), trip_count: 0, source: "weekly", status: "pending_approval", period_start: new Date("2026-11-09T07:00:00.000Z"), period_end: PERIOD_END, created_at: PERIOD_END } as never).execute();
  }
}

const createPayout = (driverId: string) => post("/admin/payouts", asker, { driverId, from: "2026-11-02T00:00:00.000Z", to: "2026-11-09T00:00:00.000Z", approvalAware: true });
const adjust = (driverId: string) => post(`/admin/drivers/${driverId}/payout-adjustments`, asker, { type: "bonus", amount: SEK(700), reason: "weekend", approvalAware: true });
const approveRun = (count: number, headers = asker) => post("/admin/payouts/runs/approve", headers, { country: "SE", periodEnd: PERIOD_END.toISOString(), reason: "weekly", expectedCount: count, expectedTotal: [SEK(count * 5000)], approvalAware: true });

/** The id of a request that waits, with the zone it was filed under. */
async function waiting(res: Awaited<ReturnType<typeof post>>, zone: string | null): Promise<string> {
  expect(res.statusCode, res.body).toBe(202);
  const id = res.json().approvalId as string;
  expect((await db().selectFrom("approvals").select("zone_id").where("approval_id", "=", id).executeTakeFirstOrThrow()).zone_id).toBe(zone);
  return id;
}

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  const named = async (role: "finance" | "dispatcher" | "support" | "ops", first_name: string | null, zoneIds?: string[]) => {
    const session = await adminSession(app, db(), role, { ...(zoneIds ? { zoneIds } : {}), now: clock.now });
    await db().updateTable("admins").set({ first_name }).where("admin_id", "=", session.adminId).execute();
    return session.headers;
  };
  asker = await named("finance", "Asta");
  allZones = await named("finance", "Bo");
  z001 = await named("finance", "Cia", ["Z001"]);
  dispatcher = await named("dispatcher", null);
  support = await named("support", "Eva");
  superAdmin = (await adminSession(app, db(), "super", { now: clock.now })).headers;
  await named("ops", "Fia"); // another admin who may approve a bonus
  await db().deleteFrom("admin_approval_settings").execute();
  await db().insertInto("admin_approval_settings").values({ id: 1, on_switch: true, max_minor: JSON.stringify({ SEK: 100 }), updated_at: clock.now }).execute();
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

const details = (approvalId: string, headers: Headers) => read(`/admin/approvals/${approvalId}`, headers);
const list = async (status: string, headers: Headers) => (await read(`/admin/approvals?status=${status}&limit=100`, headers)).body["items"] as Json[];
const ids = async (status: string, headers: Headers) => (await list(status, headers)).map((a) => a["approvalId"]);
const refused = (r: { status: number; body: Json }) => [r.status, r.body["code"], r.body["reason"]];

/** A paid ride of 250 kr of a named rider and driver in the zone. */
async function paidRide(zone = "Z001"): Promise<{ tripId: string; rider: string; driver: string }> {
  const [rider, driver] = [await insertRider(db()), await insertDriver(db())];
  await db().updateTable("riders").set({ first_name: "Rut" }).where("rider_id", "=", rider).execute();
  await db().updateTable("drivers").set({ first_name: "Dan", zone_ids: [zone], country: "SE" }).where("driver_id", "=", driver).execute();
  const tripId = await insertTrip(db(), rider, { driverId: driver, status: "completed" });
  await db().updateTable("trips").set({ zone_id: zone, payment_method: "cash", payment_status: "captured" }).where("trip_id", "=", tripId).execute();
  return { tripId, rider, driver };
}
const versionOf = async (tripId: string) => (await db().selectFrom("trips").select("version").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).version;
const refund = async (tripId: string, headers: Headers, reasonCode = "goodwill", amountMinor = 700) => post(`/admin/trips/${tripId}/refund`, headers, { expectedVersion: await versionOf(tripId), amount: SEK(amountMinor), reason: "the long way round", reasonCode, approvalAware: true });

describe("the list and the history", () => {
  it("names who asked, gives the reason in full and says when the wait ends", async () => {
    const id = await waiting(await adjust(await driverWithMoney(["Z001"])), "Z001");
    const row = (await list("pending_approval", allZones)).find((a) => a["approvalId"] === id)!;
    expect(row).toMatchObject({ requestedByName: "Asta", reason: "weekend", expiresAt: "2026-11-21T10:00:00.000Z" });
    for (const key of ["decidedBy", "decidedByName", "decisionNote", "closedBy"]) expect(row).not.toHaveProperty(key);
    expect(JSON.stringify(row)).not.toMatch(/_requester|"perms"|"zones"|@/);
  });
  it("history: approved and refused with which admin, when and the refusal's reason; the asker reads it too", async () => {
    const yes = await waiting(await adjust(await driverWithMoney(["Z001"])), "Z001");
    const no = await waiting(await adjust(await driverWithMoney(["Z001"])), "Z001");
    expect((await decide(yes, "approve", allZones)).statusCode).toBe(200);
    expect((await decide(no, "reject", z001)).statusCode).toBe(200);
    for (const who of [asker, allZones]) {
      expect((await list("approved", who)).find((a) => a["approvalId"] === yes)).toMatchObject({ status: "approved", requestedByName: "Asta", decidedByName: "Bo", decidedAt: clock.now.toISOString(), closedBy: "admin" });
      expect((await list("rejected", who)).find((a) => a["approvalId"] === no)).toMatchObject({ status: "rejected", decidedByName: "Cia", decisionNote: "not now", closedBy: "admin" });
    }
  });
  it("a payout that changed since it was asked is closed by the change, not by the admin's no; an expired one has no closer", async () => {
    const driver = await driverWithMoney(["Z001"]);
    const id = await waiting(await createPayout(driver), "Z001");
    await db().updateTable("earnings_entries").set({ amount_minor: 4000 }).where("driver_id", "=", driver).execute();
    expect((await decide(id, "approve", allZones)).json()).toMatchObject({ status: "rejected", closedBy: "changed" });
    const old = await waiting(await adjust(await driverWithMoney(["Z001"])), "Z001");
    await db().updateTable("approvals").set({ expires_at: clock.now }).where("approval_id", "=", old).execute();
    const row = (await list("expired", asker)).find((a) => a["approvalId"] === old)!;
    expect(row["status"]).toBe("expired");
    expect(row).not.toHaveProperty("closedBy");
  });
  it("an admin of some zones sees the requests of his zones and his own, waiting and history; an admin of every zone sees all", async () => {
    const [mine, other, none] = [["Z001"], ["Z002"], []].map((zones) => async () => waiting(await adjust(await driverWithMoney(zones)), zones[0] ?? null));
    const [a, b, c] = [await mine!(), await other!(), await none!()];
    await run(["Z001"]);
    const own = await waiting(await approveRun(1, z001), null);
    const seen = await ids("pending_approval", z001);
    expect([a, b, c, own].map((id) => seen.includes(id))).toEqual([true, false, false, true]);
    expect([a, b, c, own].map(((all) => (id: string) => all.includes(id))(await ids("pending_approval", allZones)))).toEqual([true, true, true, true]);
    for (const id of [a, b, c, own]) expect((await decide(id, "reject", allZones)).statusCode).toBe(200);
    const closed = await ids("rejected", z001);
    expect([a, b, c, own].map((id) => closed.includes(id))).toEqual([true, false, false, true]);
  });
});

describe("GET /admin/approvals/{approvalId}: one request's details", () => {
  it("a refund: the rider, the ride with route, price, how paid and what was given back, who pays, earlier requests of the same person", async () => {
    const ride = await paidRide();
    const first = await waiting(await refund(ride.tripId, asker, "goodwill", 500), "Z001");
    expect((await decide(first, "approve", allZones)).statusCode).toBe(200);
    clock.now = new Date(clock.now.getTime() + 60_000);
    const other = await waiting(await refund((await paidRide()).tripId, asker), "Z001"); // another rider
    const id = await waiting(await refund(ride.tripId, asker, "driver_fault"), "Z001");
    const { status, body } = await details(id, allZones);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body["approval"]).toMatchObject({ approvalId: id, status: "pending_approval", reason: "the long way round", reasonCode: "driver_fault", requestedByName: "Asta", amount: SEK(700) });
    expect(body["person"]).toEqual({ type: "rider", id: ride.rider, firstName: "Rut" });
    expect(body["ride"]).toMatchObject({ tripId: ride.tripId, status: "completed", pickupAddress: "Pickup", dropoffAddress: "Dropoff", price: SEK(25_000), paidByRider: SEK(25_000), paymentMethod: "cash", refunded: SEK(500) });
    expect(body["payer"]).toBe("driver");
    expect(body).not.toHaveProperty("payouts");
    const earlier = body["earlier"] as { items: Json[]; more: boolean };
    expect(earlier.items.map((a) => a["approvalId"])).toEqual([first]);
    expect(earlier.items[0]).toMatchObject({ status: "approved", decidedByName: "Bo" });
    expect(earlier.more).toBe(false);
    expect(JSON.stringify(body)).not.toMatch(/_requester|"perms"|"zones"|"lat"|"phone"|"email"/);
    expect((await details(other, allZones)).body["payer"]).toBe("movera");
    // A finished one: the same read.
    expect((await details(first, z001)).body["approval"]).toMatchObject({ status: "approved", decidedByName: "Bo" });
  });
  it("driver money: the driver; no ride for an adjustment, the ride for a bonus and its note as the reason", async () => {
    const driver = await driverWithMoney(["Z001"]);
    await db().updateTable("drivers").set({ first_name: "Dan" }).where("driver_id", "=", driver).execute();
    const plain = (await details(await waiting(await adjust(driver), "Z001"), allZones)).body;
    expect(plain["person"]).toEqual({ type: "driver", id: driver, firstName: "Dan" });
    for (const key of ["ride", "payer", "payouts"]) expect(plain).not.toHaveProperty(key);
    const ride = await paidRide();
    const bonus = await post(`/admin/trips/${ride.tripId}/driver-bonus`, dispatcher, { expectedVersion: await versionOf(ride.tripId), amount: SEK(900), note: "waited long", approvalAware: true });
    const id = await waiting(bonus, "Z001");
    const { body } = await details(id, dispatcher); // who asked reads his own
    expect(body["person"]).toEqual({ type: "driver", id: ride.driver, firstName: "Dan" });
    expect(body["ride"]).toMatchObject({ tripId: ride.tripId });
    expect(body["approval"]).toMatchObject({ reason: "waited long" });
    expect(body["approval"]).not.toHaveProperty("requestedByName"); // an admin without a first name
  });
  it("a weekly run: its payouts with driver, rides, amount and total, waiting, approved and refused", async () => {
    await run(["Z001", "Z002", null]);
    const no = await waiting(await approveRun(3), null);
    const yes = await waiting(await approveRun(3), null);
    const { body } = await details(no, allZones);
    expect(body).not.toHaveProperty("person");
    const payouts = body["payouts"] as { items: Json[]; total: Json[]; complete: boolean };
    expect(payouts.items).toHaveLength(3);
    expect(payouts.items[0]).toMatchObject({ payoutId: expect.any(String), driverId: expect.any(String), rides: 0, amount: SEK(5000), status: "pending_approval" });
    expect(payouts).toMatchObject({ total: [SEK(15_000)], complete: true });
    expect((await decide(no, "reject", allZones)).statusCode).toBe(200);
    expect((await decide(yes, "approve", allZones)).statusCode).toBe(200);
    for (const [id, status] of [[no, "rejected"], [yes, "approved"]] as const) {
      const after = (await details(id, allZones)).body;
      expect(after["approval"]).toMatchObject({ status });
      expect(after["payouts"]).toMatchObject({ total: [SEK(15_000)], complete: true, items: [{ status: "pending" }, { status: "pending" }, { status: "pending" }] });
    }
  });
  it("a run asked before the payouts were kept: known once approved, else complete is false", async () => {
    await run(["Z001"]);
    const id = await waiting(await approveRun(1), null);
    await db().updateTable("approvals").set({ payload: sql`payload - 'payoutIds'` as never }).where("approval_id", "=", id).execute();
    expect((await details(id, allZones)).body["payouts"]).toEqual({ items: [], total: [SEK(5000)], complete: false });
    clock.now = new Date(clock.now.getTime() + 60_000); // no other run was approved at this moment
    expect((await decide(id, "approve", allZones)).statusCode).toBe(200);
    expect((await details(id, allZones)).body["payouts"]).toMatchObject({ total: [SEK(5000)], complete: true, items: [{ amount: SEK(5000) }] });
  });
  it("read by exactly who may decide it, and by who asked; an unknown one is not found", async () => {
    const id = await waiting(await adjust(await driverWithMoney(["Z002"])), "Z002");
    expect(refused(await details(id, z001))).toEqual(REFUSED);
    expect(refused(await details(id, support))).toEqual([403, "forbidden", "missing_permission"]);
    expect((await details(id, asker)).status).toBe(200);
    const none = await waiting(await adjust(await driverWithMoney([])), null);
    expect(refused(await details(none, z001))).toEqual(REFUSED);
    expect(refused(await details("apr_none", allZones))).toEqual([404, "not_found", "approval_not_found"]);
    await run(["Z001"]);
    expect((await details(await waiting(await approveRun(1, z001), null), z001)).status).toBe(200);
  });
  it("earlier requests are only those the reader may read himself", async () => {
    const driver = await driverWithMoney(["Z002"]);
    const there = await waiting(await adjust(driver), "Z002");
    await db().updateTable("drivers").set({ zone_ids: ["Z001"] }).where("driver_id", "=", driver).execute();
    clock.now = new Date(clock.now.getTime() + 60_000);
    const here = await waiting(await adjust(driver), "Z001");
    const earlier = async (headers: Headers) => ((await details(here, headers)).body["earlier"] as { items: Json[] }).items.map((a) => a["approvalId"]);
    expect(await earlier(allZones)).toEqual([there]);
    expect(await earlier(z001)).toEqual([]);
  });
});

describe("a row of the list names the person, and a weekly run its country and period", () => {
  const rowOf = async (id: string, status: string, headers = superAdmin) => (await list(status, headers)).find((r) => r["approvalId"] === id)!;
  it("the same person as the details, waiting and history: rider and driver; id and first name only", async () => {
    const [first, second] = [await paidRide(), await paidRide()];
    await db().updateTable("riders").set({ first_name: "Karim" }).where("rider_id", "=", first.rider).execute();
    await db().updateTable("riders").set({ first_name: "" }).where("rider_id", "=", second.rider).execute();
    const driver = await driverWithMoney(["Z001"]);
    await db().updateTable("drivers").set({ first_name: "Dina" }).where("driver_id", "=", driver).execute();
    const people = [
      [await waiting(await refund(first.tripId, asker), "Z001"), { type: "rider", id: first.rider, firstName: "Karim" }],
      [await waiting(await refund(second.tripId, asker), "Z001"), { type: "rider", id: second.rider }],
      [await waiting(await adjust(driver), "Z001"), { type: "driver", id: driver, firstName: "Dina" }],
    ] as const;
    for (const status of ["pending_approval", "rejected"]) {
      for (const [id, person] of people) {
        expect((await rowOf(id, status))["person"]).toEqual(person);
        expect((await details(id, superAdmin)).body["person"]).toEqual(person);
        if (status === "pending_approval") expect((await decide(id, "reject", superAdmin)).statusCode).toBe(200);
      }
    }
  });
  it("a weekly run has its country and the end of its period, and no person; no other request has them", async () => {
    await run(["Z001"]);
    const id = await waiting(await approveRun(1), null);
    const row = await rowOf(id, "pending_approval");
    expect(row).toMatchObject({ country: "SE", periodEnd: PERIOD_END.toISOString() });
    expect(row).not.toHaveProperty("person");
    expect((await decide(id, "approve", allZones)).statusCode).toBe(200);
    expect(await rowOf(id, "approved")).toMatchObject({ country: "SE", periodEnd: PERIOD_END.toISOString() });
    const other = await rowOf(await waiting(await adjust(await driverWithMoney(["Z001"])), "Z001"), "pending_approval");
    expect(other).not.toHaveProperty("country");
    expect(other).not.toHaveProperty("periodStart");
    expect(other).not.toHaveProperty("periodEnd");
  });
  it("a weekly run's period starts with the earliest of its own payouts; a run whose payouts are not known has no start", async () => {
    const start = async (id: string, status: string) => {
      const row = await rowOf(id, status);
      expect(((await details(id, superAdmin)).body["approval"] as Json)["periodStart"]).toBe(row["periodStart"]);
      return row["periodStart"];
    };
    const early = new Date("2026-11-02T07:00:00.000Z");
    await run(["Z001", "Z002"]);
    const one = await db().selectFrom("payouts").select("payout_id").where("status", "=", "pending_approval").executeTakeFirstOrThrow();
    await db().updateTable("payouts").set({ period_start: early }).where("payout_id", "=", one.payout_id).execute();
    const kept = await waiting(await approveRun(2), null);
    const older = await waiting(await approveRun(2), null);
    await db().updateTable("approvals").set({ payload: sql`payload - 'payoutIds'` as never }).where("approval_id", "=", older).execute();
    expect(await start(kept, "pending_approval")).toBe(early.toISOString());
    expect(await start(older, "pending_approval")).toBeUndefined();
    clock.now = new Date(clock.now.getTime() + 60_000); // no other run was approved at this moment
    expect((await decide(older, "approve", allZones)).statusCode).toBe(200);
    expect(await start(older, "approved")).toBe(early.toISOString());
    // Another run on the same page keeps its own start.
    await run(["Z001"]);
    expect(await start(await waiting(await approveRun(1), null), "pending_approval")).toBe("2026-11-09T07:00:00.000Z");
    expect(await start(kept, "pending_approval")).toBe(early.toISOString());
    // One of its payouts is gone: its earliest start is not known.
    await db().deleteFrom("payouts").where("payout_id", "=", one.payout_id).execute();
    expect(await start(kept, "pending_approval")).toBeUndefined();
  });
  it("an approved refund carries the moment it was made in decidedAt", async () => {
    const { tripId } = await paidRide();
    const id = await waiting(await refund(tripId, asker), "Z001");
    clock.now = new Date(clock.now.getTime() + 60_000);
    expect((await decide(id, "approve", allZones)).statusCode).toBe(200);
    const made = await db().selectFrom("refunds").select("created_at").where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect((await rowOf(id, "approved"))["decidedAt"]).toBe(made.created_at.toISOString());
  });
});

describe("approved with the admin's own code", () => {
  /** What the server writes when no other admin could approve and the admin gave his own code (runOrRequest). */
  const ownCode = async (driverId: string, zone: string, admin: Headers) => {
    const { body } = await read("/admin/auth/me", admin);
    const detail = { type: "bonus", amount: SEK(700), reason: "alone today", driverId, amountMinor: 700, totalMinor: 700, currency: "SEK" };
    const row = await db().insertInto("admin_audit").values({ admin_id: body["adminId"] as string, action: "money.payout_adjustment.self_approved_2fa", target_type: "driver", target_id: driverId, zone_id: zone, detail: JSON.stringify(detail), at: clock.now }).returning("audit_id").executeTakeFirstOrThrow();
    return `aud_${row.audit_id}`;
  };
  it("stands in the history: asker and approver are the same admin and it says so; it is never waiting or refused", async () => {
    clock.now = new Date(clock.now.getTime() + 60_000);
    const driver = await driverWithMoney(["Z001"]);
    const id = await ownCode(driver, "Z001", asker);
    const row = (await list("approved", allZones))[0]!;
    expect(row).toMatchObject({ approvalId: id, action: "money.payout_adjustment", targetId: driver, status: "approved", approvedWithOwnCode: true, requestedByName: "Asta", decidedByName: "Asta", reason: "alone today", amount: SEK(700), closedBy: "admin" });
    expect(row["requestedBy"]).toBe(row["decidedBy"]);
    expect(row).not.toHaveProperty("expiresAt");
    for (const status of ["pending_approval", "rejected", "expired"]) expect(await ids(status, allZones)).not.toContain(id);
    for (const other of await list("approved", allZones)) if (other["approvalId"] !== id) expect(other).not.toHaveProperty("approvedWithOwnCode");
  });
  it("follows the same zones, opens in the details, counts as an earlier request, and cannot be decided", async () => {
    const driver = await driverWithMoney(["Z002"]);
    const id = await ownCode(driver, "Z002", asker);
    expect(await ids("approved", z001)).not.toContain(id);
    expect(refused(await details(id, z001))).toEqual(REFUSED);
    expect((await details(id, allZones)).body).toMatchObject({ approval: { approvalId: id, approvedWithOwnCode: true }, person: { type: "driver", id: driver }, earlier: { items: [] } });
    clock.now = new Date(clock.now.getTime() + 60_000);
    const next = await waiting(await adjust(driver), "Z002");
    expect(((await details(next, allZones)).body["earlier"] as { items: Json[] }).items.map((a) => a["approvalId"])).toEqual([id]);
    expect((await decide(id, "approve", allZones)).statusCode).toBe(404);
  });
  it("pages run through both kinds, newest first, each once", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const { body }: { body: Json } = await read(`/admin/approvals?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, superAdmin);
      const items = body["items"] as Json[];
      expect(items.length).toBeGreaterThan(0);
      seen.push(...items.map((a) => `${String(a["requestedAt"])}|${String(a["approvalId"])}`));
      cursor = body["nextCursor"] as string | null;
    } while (cursor);
    const all = await Promise.all([db().selectFrom("approvals").select("approval_id").execute(), db().selectFrom("admin_audit").select("audit_id").where("action", "like", "%.self\\_approved\\_2fa").execute()]);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toHaveLength(all[0].length + all[1].length);
    expect(seen.map((s) => s.split("|")[0])).toEqual(seen.map((s) => s.split("|")[0]).sort().reverse());
  });
});

describe("an asker without approval.decide", () => {
  it("lists only his own requests, with the refusal's reason; an admin who asked nothing gets an empty list", async () => {
    const ride = await paidRide();
    const id = await waiting(await post(`/admin/trips/${ride.tripId}/driver-bonus`, dispatcher, { expectedVersion: await versionOf(ride.tripId), amount: SEK(900), approvalAware: true }), "Z001");
    await waiting(await adjust(await driverWithMoney(["Z001"])), "Z001");
    const mine = await ids("pending_approval", dispatcher);
    expect(mine).toContain(id);
    const asked = new Set((await db().selectFrom("approvals").select("approval_id").where("action", "=", "money.driver_bonus").execute()).map((a) => a.approval_id));
    expect(mine.every((x) => asked.has(x as string))).toBe(true);
    const superNo = await db().updateTable("approvals").set({ status: "rejected", decided_by: "adm_x", decided_at: clock.now, decision_note: "too much" }).where("approval_id", "=", id).execute();
    expect(superNo).toBeDefined();
    expect((await list("rejected", dispatcher)).find((a) => a["approvalId"] === id)).toMatchObject({ decisionNote: "too much" });
    expect((await read("/admin/approvals", support)).body).toEqual({ items: [], nextCursor: null });
  });
  it("approval.decide lists only the requests whose own permission the admin has, waiting and history; the details follow", async () => {
    const config = (await adminSession(app, db(), "config", { now: clock.now })).headers; // approval.decide without finance.edit
    const [no, yes] = [await waiting(await adjust(await driverWithMoney(["Z001"])), "Z001"), await waiting(await refund((await paidRide()).tripId, asker), "Z001")];
    const seen = async (status: string) => [no, yes].map(((all) => (id: string) => all.includes(id))(await ids(status, config)));
    expect(await seen("pending_approval")).toEqual([false, true]);
    expect(refused(await details(no, config))).toEqual([403, "forbidden", "missing_permission"]);
    expect((await details(yes, config)).status).toBe(200);
    for (const id of [no, yes]) expect((await decide(id, "reject", allZones)).statusCode).toBe(200);
    expect(await seen("rejected")).toEqual([false, true]);
  });
});
