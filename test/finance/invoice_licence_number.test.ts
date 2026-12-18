import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Release 1 integration fix 2 (contract.json#sellerDetails.invoice.snapshot "licenceNumber slot" + #documentNumbers
 * riderApp: "the number reaches rider invoices through the seller details, which copy Fleet.licenceNumber once it
 * exists"): the seller snapshot written at the end copies fleets.licence_number (P1d, migration 0210) when the company
 * has one; the invoice and its PDF then name it. A later change of the number changes nothing in a written snapshot.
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

describe("integration fix 2: the invoice snapshot copies the company's licence number", () => {
  const snapSeller = async (id: string) => (await sim.db.selectFrom("trip_seller_snapshots").select("seller").where("trip_id", "=", id).executeTakeFirstOrThrow()).seller as Json;
  const setNumber = (n: string | null) => sim.db.updateTable("fleets").set({ licence_number: n }).where("fleet_id", "=", fleetId).execute();

  it("a company without a number: no licenceNumber in the snapshot or the invoice", async () => {
    expect((await settings(() => ({ lineRules: Object.fromEntries(LINE_TYPES.map((t) => [t, { rule: "country_rate" }])), vatRatePct: 6, invoiceRetentionYears: 7, platformRetentionYears: 10 }))).status).toBe(200);
    const fv = (await admin.get(`/admin/fleets/${fleetId}`)).body["fleet"]["version"];
    expect((await admin.send("PUT", `/admin/fleets/${fleetId}/seller-details`, { expectedVersion: fv, vatNumber: "SE556036079301", vatRegisteredFrom: "2026-01-01", reason: "Registration certificate" })).status).toBe(200);
    expect((await snapSeller(tripId))["licenceNumber"]).toBeUndefined();
    const inv = await admin.get(`/admin/trips/${tripId}/invoice`);
    expect(inv.status).toBe(200);
    expect(inv.body["invoice"]["seller"]["licenceNumber"]).toBeUndefined();
  });

  it("a company with a number: the snapshot and the invoice carry it; a later change keeps the written one", async () => {
    await setNumber("TL-12345");
    const second = await rideDone();
    expect((await snapSeller(second))["licenceNumber"]).toBe("TL-12345");
    await setNumber("TL-99999");
    const inv = await admin.get(`/admin/trips/${second}/invoice`);
    expect(inv.status).toBe(200);
    expect(inv.body["invoice"]["seller"]["licenceNumber"]).toBe("TL-12345");
    expect((await snapSeller(second))["licenceNumber"]).toBe("TL-12345");
  });
});
