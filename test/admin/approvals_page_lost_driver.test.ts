import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
// The app first (approvals.ts, imported first, meets an older import cycle through guard.ts).
import { bookAndAccept, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Rider } from "../e2e/harness.js";

/**
 * The approvals page (contract.json#adminApproval.page) with a driver bonus given while a trip is cancelled or reassigned
 * (adminApproval.partB.bonusInside): the request is about the driver who LOST the trip, never the one who has it now.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let owner: Admin;
let second: Admin;
let rider: Rider;
let lost: Driver;
let next: Driver;
type Json = Record<string, unknown>;
type Item = Json & { approvalId: string; person?: { type: string; id: string; firstName?: string } };
const db = () => sim.database.db;
const BONUS = { amountMinor: 15_000, currency: "SEK" };
const versionOf = async (tripId: string) => Number((await owner.trip(tripId))["version"]);
const firstName = async (driverId: string) => (await db().selectFrom("drivers").select("first_name").where("driver_id", "=", driverId).executeTakeFirstOrThrow()).first_name;
const listed = async (approvalId: string) => ((await second.get("/admin/approvals?limit=50")).body["items"] as Item[]).find((i) => i.approvalId === approvalId)!;
const details = async (approvalId: string) => (await second.get(`/admin/approvals/${approvalId}`)).body as { person?: Item["person"]; earlier: { items: Item[] } };

/** A trip the first driver had, taken from him with a bonus that waits for a second admin. */
async function losesTheTrip(path: "cancel" | "reassign"): Promise<{ tripId: string; approvalId: string }> {
  const { tripId } = await bookAndAccept(sim, rider, lost);
  const res = await owner.tripCommand(tripId, path, { expectedVersion: await versionOf(tripId), reasonCode: "admin_operational", note: "test", driverBonus: BONUS, approvalAware: true });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { tripId, approvalId: String((res.body["bonusApproval"] as Json)["approvalId"]) };
}
const nextDriverHas = (tripId: string) => db().updateTable("trips").set({ driver_id: next.id }).where("trip_id", "=", tripId).execute();
const bonusButton = async (tripId: string) => {
  const res = await owner.tripCommand(tripId, "driver-bonus", { expectedVersion: await versionOf(tripId), amount: BONUS, approvalAware: true });
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  return String(res.body["approvalId"]);
};

/** The rider and the drivers are free again. */
async function endOpenTrips() {
  for (const t of await db().selectFrom("trips").select(["trip_id", "version"]).where("ended_at", "is", null).execute())
    expect((await owner.tripCommand(t.trip_id, "cancel", { expectedVersion: t.version, reasonCode: "admin_operational", note: "next" })).status).toBe(200);
}

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  owner = await sim.owner();
  second = await sim.admin("super");
  rider = await sim.rider(0);
  lost = await sim.driver(0, PLACES.nearSergels);
  next = await sim.driver(1, null);
  await db().deleteFrom("admin_approval_settings").execute();
  await db().insertInto("admin_approval_settings").values({ id: 1, on_switch: true, max_minor: JSON.stringify({ SEK: 10_000 }), updated_at: sim.clock.now }).execute();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

beforeEach(endOpenTrips);

describe("a bonus for the driver who lost the trip, on the approvals page", () => {
  it.each(["cancel", "reassign"] as const)("%s: the list and the details name him", async (path) => {
    const { approvalId } = await losesTheTrip(path);
    const him = { type: "driver", id: lost.id, firstName: await firstName(lost.id) };
    expect((await listed(approvalId)).person).toEqual(him);
    expect((await details(approvalId)).person).toEqual(him);
  });

  it("another driver has the trip now: the request still names the one who lost it, before and after the decision", async () => {
    const { tripId, approvalId } = await losesTheTrip("reassign");
    await nextDriverHas(tripId);
    expect((await listed(approvalId)).person?.id).toBe(lost.id);
    expect((await details(approvalId)).person?.id).toBe(lost.id);
    expect((await second.post(`/admin/approvals/${approvalId}/approve`, {})).status).toBe(200);
    expect((await listed(approvalId)).person?.id).toBe(lost.id);
  });

  it("earlier requests: it is one of the driver who lost the trip, not of the one who has it", async () => {
    const { tripId, approvalId } = await losesTheTrip("reassign");
    await nextDriverHas(tripId);
    await sim.advance(1);
    const ofNext = await bonusButton(tripId);
    expect((await details(ofNext)).person?.id).toBe(next.id);
    expect((await details(ofNext)).earlier.items.map((i) => i.approvalId)).not.toContain(approvalId);
    await endOpenTrips();
    await sim.advance(1);
    const later = await losesTheTrip("cancel");
    const ofLost = (await details(later.approvalId)).earlier.items;
    expect(ofLost.map((i) => i.approvalId)).toContain(approvalId);
    expect(ofLost.map((i) => i.approvalId)).not.toContain(ofNext);
  });

  it("a bonus on the trip itself is about the driver who has the trip", async () => {
    const { tripId } = await bookAndAccept(sim, rider, lost);
    expect((await listed(await bonusButton(tripId))).person?.id).toBe(lost.id);
  });
});
