import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Release 1 integration fix 1 (contract.json#sellerDetails.invoice.creditNotes): a refund done AFTER the invoice was made
 * gets its credit note in the refund's own transaction (createRefund calls the one server function), not only when the
 * invoice is next read. Job 4 (owner 2026-12-21): a refund before the invoice gets its credit note when the invoice is made,
 * and the invoice never shows a refund.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let near: Driver;
let admin: Admin;
let fleetId = "";
let tripId = "";
const LINE_TYPES = ["base", "distance", "time", "fixed_route", "surge", "minimum_adjust", "maximum_adjust", "stops", "extras", "airport", "reservation_fee", "waiting", "stop_waiting", "rider_raise", "app_fee", "pickup_fee", "rounding", "outstanding_fee", "tip", "cancel", "no_show"];

async function rideDone(): Promise<string> {
  const { tripId: id } = await rider.book();
  await sim.tick();
  const offer = await near.offerFor(id);
  expect((await near.accept(offer!)).status).toBe(200);
  for (const path of ["head-to-pickup", "arrive", "board", "start"]) {
    if (path === "arrive") await near.moveTo(PLACES.sergels);
    expect((await near.command(id, path)).status, path).toBe(200);
  }
  await sim.advance(60);
  await near.moveTo(PLACES.medborgar);
  await sim.advance(17 * 60);
  await near.moveTo(PLACES.medborgar);
  expect((await near.command(id, "complete")).status).toBe(200);
  return id;
}
const settings = async (change: (s: Json) => Json) => {
  const now = (await admin.get("/admin/invoice-settings/SE")).body;
  const { country: _c, version, updatedAt: _u, ...values } = now as Json;
  return admin.send("PUT", "/admin/invoice-settings/SE", { ...values, ...change(values), expectedVersion: version, reason: "Accountant's answer" });
};

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  near = await sim.driver(1, PLACES.nearSergels);
  admin = await sim.owner();
  fleetId = (await sim.db.selectFrom("fleets").select("fleet_id").executeTakeFirstOrThrow()).fleet_id;
  await sim.db.updateTable("fleets").set({ org_number: "556036-0793" }).where("fleet_id", "=", fleetId).execute();
  await sim.db.updateTable("riders").set({ first_name: "Sara" }).where("rider_id", "=", rider.id).execute();
  tripId = await rideDone();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("integration fix 1: the credit note is made by the refund", () => {
  const notes = () => sim.db.selectFrom("ride_credit_notes").select(["refund_id", "number"]).where("invoice_id", "in", sim.db.selectFrom("ride_invoices").select("invoice_id").where("trip_id", "=", tripId)).execute();
  const version = async () => (await admin.trip(tripId)).version;

  it("a refund before the invoice: its credit note is made with the invoice; the invoice shows no refund", async () => {
    expect((await settings(() => ({ lineRules: Object.fromEntries(LINE_TYPES.map((t) => [t, { rule: "country_rate" }])), vatRatePct: 6, invoiceRetentionYears: 7, platformRetentionYears: 10 }))).status).toBe(200);
    const fv = (await admin.get(`/admin/fleets/${fleetId}`)).body["fleet"]["version"];
    expect((await admin.send("PUT", `/admin/fleets/${fleetId}/seller-details`, { expectedVersion: fv, vatNumber: "SE556036079301", vatRegisteredFrom: "2026-01-01", reason: "Registration certificate" })).status).toBe(200);
    const before = await admin.tripCommand(tripId, "refund", { expectedVersion: await version(), amount: { amountMinor: 500, currency: "SEK" }, reason: "Detour before the invoice" });
    expect(before.status).toBe(201);
    const inv = await admin.get(`/admin/trips/${tripId}/invoice`);
    expect(inv.status, JSON.stringify(inv.body)).toBe(200);
    expect(inv.body["invoice"]).not.toHaveProperty("refundedBeforeMinor");
    expect(inv.body["creditNotes"]).toHaveLength(1);
    expect(inv.body["creditNotes"][0]).toMatchObject({ refundId: before.body["refundId"], totals: { amountMinor: 500 } });
    expect((await notes()).map((n) => n.refund_id)).toEqual([before.body["refundId"]]);
  });

  it("a refund after the invoice: its credit note exists when the refund answers, before any read; a read adds none", async () => {
    await sim.advance(60); // the test clock stands still; "after the invoice" is a later time
    const res = await admin.tripCommand(tripId, "refund", { expectedVersion: await version(), amount: { amountMinor: 1000, currency: "SEK" }, reason: "Detour after the invoice" });
    expect(res.status).toBe(201);
    expect(await notes()).toHaveLength(2); // the first test's refund and this one
    const made = (await notes()).filter((n) => n.refund_id === res.body["refundId"]);
    expect(made).toHaveLength(1);
    const inv = await admin.get(`/admin/trips/${tripId}/invoice`);
    expect(inv.body["creditNotes"]).toHaveLength(2);
    expect(inv.body["creditNotes"][1]["number"]).toBe(made[0]!.number);
    expect(await notes()).toHaveLength(2);
  });

  it("a trip with no invoice yet: the refund makes no invoice and no credit note", async () => {
    const second = await rideDone();
    const res = await admin.tripCommand(second, "refund", { expectedVersion: (await admin.trip(second)).version, amount: { amountMinor: 300, currency: "SEK" }, reason: "Detour" });
    expect(res.status).toBe(201);
    expect(await sim.db.selectFrom("ride_invoices").select("invoice_id").where("trip_id", "=", second).execute()).toEqual([]);
  });
});
