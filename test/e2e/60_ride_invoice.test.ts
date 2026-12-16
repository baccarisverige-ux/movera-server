import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeSellerSnapshot } from "../../src/finance/invoices.js";
import { newId } from "../../src/ids.js";
import { insertTrip } from "../support/seed.js";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * Contract v0.18.226 P1b step 2B (contract.json#sellerDetails.invoice, finish.receipt.fields226; owner 2026-12-16: a
 * simple receipt for every ride, an invoice on request with the fleet as the seller; Fable's VAT rulings): the seller
 * snapshot written at the paid end and never rewritten, the invoice made on the first request with one gap-free number
 * of the seller's own series (also under two requests at once), VAT from the per-country settings (unset -> 409 naming
 * what is missing), the seller's VAT status on the ride's day, credit notes only for refunds after the invoice, who may
 * read it (rider, the driver, the seller fleet's owner; another member 403; admin audited), Movera-seller fees and old
 * trips without an invoice, and the receipt additions.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let owner: Driver;
let near: Driver;
let other: Driver;
let admin: Admin;
let fleetId = "";
const LINE_TYPES = ["base", "distance", "time", "fixed_route", "surge", "minimum_adjust", "maximum_adjust", "stops", "extras", "airport", "reservation_fee", "waiting", "stop_waiting", "rider_raise", "app_fee", "pickup_fee", "rounding", "outstanding_fee", "tip", "cancel", "no_show"];

async function rideDone(): Promise<string> {
  const { tripId } = await rider.book();
  await sim.tick();
  const offer = await near.offerFor(tripId);
  expect(offer, "offer").toBeDefined();
  expect((await near.accept(offer!)).status).toBe(200);
  for (const path of ["head-to-pickup", "arrive", "board", "start"]) {
    if (path === "arrive") await near.moveTo(PLACES.sergels);
    expect((await near.command(tripId, path)).status, path).toBe(200);
  }
  await sim.advance(60);
  await near.moveTo(PLACES.medborgar);
  await sim.advance(17 * 60);
  await near.moveTo(PLACES.medborgar);
  const done = await near.command(tripId, "complete");
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  return tripId;
}
const invoiceOf = (who: Rider | Driver | Admin, tripId: string) => who.get(`${who === admin ? "/admin" : who === rider ? "" : "/driver"}/trips/${tripId}/invoice`);
const settings = async (country: string, change: (s: Json) => Json) => {
  const now = (await admin.get(`/admin/invoice-settings/${country}`)).body;
  const { country: _c, version, updatedAt: _u, ...values } = now as Json;
  return admin.send("PUT", `/admin/invoice-settings/${country}`, { ...values, ...change(values), expectedVersion: version, reason: "Accountant's answer" });
};
const fleetVersion = async () => (await admin.get(`/admin/fleets/${fleetId}`)).body["fleet"]["version"] as number;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  owner = await sim.driver(0, null);
  near = await sim.driver(1, PLACES.nearSergels);
  other = await sim.driver(2, null);
  admin = await sim.owner();
  fleetId = (await sim.db.selectFrom("fleets").select("fleet_id").executeTakeFirstOrThrow()).fleet_id;
  // The test fleet's org number has no valid check digit; a real one is needed for a VAT number.
  await sim.db.updateTable("fleets").set({ org_number: "556036-0793" }).where("fleet_id", "=", fleetId).execute();
  await sim.db.updateTable("riders").set({ first_name: "Sara" }).where("rider_id", "=", rider.id).execute();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("v0.18.226 ride invoice", () => {
  let tripId = "";

  it("the paid end writes the seller snapshot; the receipt carries the new optional fields", async () => {
    tripId = await rideDone();
    const snap = await sim.db.selectFrom("trip_seller_snapshots").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect(snap).toMatchObject({ seller_type: "fleet", seller_id: fleetId, currency: "SEK", country: "SE" });
    expect(snap.seller).toMatchObject({ fleetId, name: "Movera Test AB", orgNumber: "556036-0793", address: "Testgatan 1, 151 72 Södertälje" });
    expect(snap.vehicle).toMatchObject({ plate: "TST 002", make: "Toyota", model: "Corolla" });
    expect(snap.recipient).toEqual({ name: "Sara" });
    const receipt = (await rider.get(`/trips/${tripId}/receipt`)).body;
    expect(receipt).toMatchObject({ vehicle: { plate: "TST 002" }, driver: { firstName: "Test" }, categoryLabel: expect.any(String) });
    expect(receipt.startedAt).toEqual(expect.any(String));
    expect(receipt.durationSeconds).toBeGreaterThan(0);
    expect(receipt.driver.rating).toBeUndefined(); // fewer than 5 ratings: the public rule shows none
    expect(receipt.payment).toBeUndefined(); // pay in car
    expect(JSON.stringify(receipt)).not.toContain("556036");
  });

  it("unset settings: 409 naming the missing line types; unknown seller VAT: 409", async () => {
    const res = await invoiceOf(rider, tripId);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ reason: "invoice_vat_rules_missing" });
    const snap = await sim.db.selectFrom("trip_seller_snapshots").select("lines").where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    const types = [...new Set((snap.lines as Array<{ lineType: string }>).map((l) => l.lineType))].sort();
    expect([...(res.body["details"] as string[])].sort()).toEqual(types);
    expect((await settings("SE", () => ({ lineRules: Object.fromEntries(LINE_TYPES.map((t) => [t, { rule: "country_rate" }])) }))).status).toBe(200);
    expect((await invoiceOf(rider, tripId)).body["details"]).toEqual(["vatRatePct"]);
    const saved = await settings("SE", () => ({ vatRatePct: 6, invoiceRetentionYears: 7, platformRetentionYears: 10 }));
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const unknown = await invoiceOf(rider, tripId);
    expect(unknown.status).toBe(409);
    expect(unknown.body["reason"]).toBe("invoice_seller_vat_unknown");
    // The admin enters the VAT answer, valid from before the ride.
    const vat = await admin.send("PUT", `/admin/fleets/${fleetId}/seller-details`, { expectedVersion: await fleetVersion(), vatNumber: "SE556036079301", vatRegisteredFrom: "2026-01-01", reason: "Registration certificate" });
    expect(vat.status, JSON.stringify(vat.body)).toBe(200);
  });

  it("two first requests at once: one invoice, one number; amounts add up to the minor unit", async () => {
    const [a, b] = await Promise.all([invoiceOf(rider, tripId), invoiceOf(admin, tripId)]);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body["invoice"]["number"]).toBe(b.body["invoice"]["number"]);
    expect(a.body["invoice"]["number"]).toMatch(/^[A-Z0-9-]+-000001$/);
    expect(await sim.db.selectFrom("ride_invoices").select("number").where("trip_id", "=", tripId).execute()).toHaveLength(1);
    const inv = a.body["invoice"];
    expect(inv).toMatchObject({ tripId, seller: { fleetId, name: "Movera Test AB", vatRegistered: true, vatNumber: "SE556036079301" }, vehicle: { plate: "TST 002" }, recipient: { name: "Sara" }, currency: "SEK", country: "SE" });
    expect(inv.seller.licenceNumber).toBeUndefined();
    const trip = await sim.db.selectFrom("trips").select("fare_minor").where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    let total = 0;
    for (const l of inv.lines) {
      expect(l.exMinor + l.vatMinor).toBe(l.amountMinor);
      expect(l.ratePct).toBe(6);
      total += l.amountMinor;
    }
    expect(total).toBe(Number(trip.fare_minor));
    expect(inv.totals.exMinor + inv.totals.vatMinor).toBe(inv.totals.amountMinor);
    expect(inv.totals.amountMinor).toBe(total);
    const audits = await sim.db.selectFrom("admin_audit").select(["action"]).where("target_id", "=", tripId).where("action", "in", ["invoice.create", "invoice.download"]).execute();
    expect(audits.map((x) => x.action).filter((x) => x === "invoice.create")).toHaveLength(1);
    expect(audits.some((x) => x.action === "invoice.download")).toBe(true);
  });

  it("never rewritten: a later plate, address or VAT change leaves the snapshot and the invoice as they were", async () => {
    const before = (await invoiceOf(rider, tripId)).body;
    await sim.db.updateTable("vehicles").set({ plate: "NEW 999" }).where("plate", "=", "TST 002").execute();
    await sim.db.updateTable("fleets").set({ address: "Ny adress 5" }).where("fleet_id", "=", fleetId).execute();
    expect((await admin.send("PUT", `/admin/fleets/${fleetId}/seller-details`, { expectedVersion: await fleetVersion(), vatRegistered: false, reason: "Deregistered" })).status).toBe(200);
    // What erasing the rider does to her row (riders.first_name emptied): the snapshot keeps the name for the books.
    await sim.db.updateTable("riders").set({ first_name: "" }).where("rider_id", "=", rider.id).execute();
    const after = (await invoiceOf(rider, tripId)).body;
    expect(after).toEqual(before);
    expect((await sim.db.selectFrom("trip_seller_snapshots").select("recipient").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).recipient).toEqual({ name: "Sara" });
    await sim.db.updateTable("riders").set({ first_name: "Sara" }).where("rider_id", "=", rider.id).execute();
    expect((await sim.db.selectFrom("trip_seller_snapshots").select("vehicle").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).vehicle).toMatchObject({ plate: "TST 002" });
    await sim.db.updateTable("vehicles").set({ plate: "TST 002" }).where("plate", "=", "NEW 999").execute();
    // Registered again from today on (the next rides).
    expect((await admin.send("PUT", `/admin/fleets/${fleetId}/seller-details`, { expectedVersion: await fleetVersion(), vatRegistered: true, vatNumber: "SE556036079301", reason: "Registered again" })).status).toBe(200);
  });

  it("who may read it: the rider, the driver, the seller fleet's owner; another member 403", async () => {
    expect((await invoiceOf(near, tripId)).status).toBe(200);
    expect((await invoiceOf(owner, tripId)).status).toBe(200);
    const res = await invoiceOf(other, tripId);
    expect(res.status).toBe(403);
    expect(res.body["reason"]).toBe("not_trip_driver");
  });

  it("a refund after the invoice gives a credit note with the next number; before the invoice, none", async () => {
    const inv = (await invoiceOf(rider, tripId)).body["invoice"];
    const at = new Date(new Date(inv.issuedAt).getTime() + 60_000);
    await sim.db.insertInto("refunds").values({ refund_id: newId("rfd"), trip_id: tripId, rider_id: rider.id, currency: "SEK", amount_minor: 1000, reason: "Detour", status: "done", created_by: "test", created_at: at } as never).execute();
    const view = (await invoiceOf(rider, tripId)).body;
    expect(view.creditNotes).toHaveLength(1);
    const cn = view.creditNotes[0];
    expect(cn).toMatchObject({ invoiceNumber: inv.number, invoiceIssuedAt: inv.issuedAt, totals: { amountMinor: 1000 } });
    expect(cn.number).toMatch(/-000002$/);
    expect(cn.totals.exMinor + cn.totals.vatMinor).toBe(1000);
    expect(cn.lines.reduce((s: number, l: { amountMinor: number }) => s + l.amountMinor, 0)).toBe(1000);
    // Read again: still one credit note.
    expect((await invoiceOf(admin, tripId)).body.creditNotes).toHaveLength(1);

    const second = await rideDone();
    await sim.db.insertInto("refunds").values({ refund_id: newId("rfd"), trip_id: second, rider_id: rider.id, currency: "SEK", amount_minor: 500, reason: "Before", status: "done", created_by: "test", created_at: sim.clock.now } as never).execute();
    const v2 = (await invoiceOf(rider, second)).body;
    expect(v2.creditNotes).toEqual([]);
    expect(v2.invoice.refundedBeforeMinor).toBe(500);
    expect(v2.invoice.number).toMatch(/-000003$/);
  });

  it("a seller not registered for VAT: no VAT, and the country's exempt sentence (unset -> 409)", async () => {
    expect((await admin.send("PUT", `/admin/fleets/${fleetId}/seller-details`, { expectedVersion: await fleetVersion(), vatRegistered: false, reason: "Below the limit" })).status).toBe(200);
    const third = await rideDone();
    const missing = await invoiceOf(rider, third);
    expect(missing.status).toBe(409);
    expect(missing.body["details"]).toEqual(["exemptText"]);
    expect((await settings("SE", () => ({ exemptText: { sv: "Undantagen från moms.", fr: "Exonéré de TVA.", en: "Exempt from VAT." } }))).status).toBe(200);
    const inv = (await invoiceOf(rider, third)).body["invoice"];
    expect(inv.seller.vatRegistered).toBe(false);
    expect(inv.seller.vatNumber).toBeUndefined();
    expect(inv.totals.vatMinor).toBe(0);
    expect(inv.exemptText.sv).toBe("Undantagen från moms.");
    // The "issued on behalf" line: off by default (owner "Do like Bolt"); on needs a text; only printed when on.
    expect(inv.onBehalfText).toBeUndefined();
    expect((await admin.get("/admin/invoice-settings/FR")).body).toMatchObject({ onBehalfOn: false, onBehalfText: null });
    expect((await settings("SE", () => ({ onBehalfOn: true, onBehalfText: null }))).status).toBe(400);
    expect((await settings("SE", () => ({ onBehalfOn: false, onBehalfText: { sv: "I säljarens namn.", fr: "Au nom du vendeur.", en: "On behalf of the seller." } }))).status).toBe(200);
    const fourth = await rideDone();
    expect((await invoiceOf(rider, fourth)).body.invoice.onBehalfText).toBeUndefined();
    const audits = (await sim.db.selectFrom("admin_audit").select("detail").where("action", "=", "invoice.settings").execute()).map((a) => a.detail);
    expect(audits).toContainEqual({ country: "SE", reason: "Accountant's answer", changed: ["onBehalfText"] });
  });

  it("no invoice: a trip ended before this release, and a fee Movera sells (no driver share)", async () => {
    const old = await insertTrip(sim.db, rider.id, { status: "completed" });
    await sim.db.updateTable("trips").set({ ended_at: sim.clock.now, payment_status: "captured" }).where("trip_id", "=", old).execute();
    expect((await invoiceOf(rider, old)).body).toMatchObject({ reason: "no_invoice_for_trip" });
    const fee = await insertTrip(sim.db, rider.id, { status: "cancelled_by_rider" });
    const cancellation = { actor: "rider", reasonCode: "changed_mind", fee: { amountMinor: 5000, currency: "SEK" }, feeStatus: "owed", feeKind: "cancel", driverShare: { amountMinor: 0, currency: "SEK" } };
    await sim.db.updateTable("trips").set({ zone_id: "Z001", ended_at: sim.clock.now, cancellation: JSON.stringify(cancellation), fare_minor: 5000, fare_lines: JSON.stringify([{ code: "cancel_fee", amount: { amountMinor: 5000, currency: "SEK" } }]) } as never).where("trip_id", "=", fee).execute();
    const row = await sim.db.selectFrom("trips").selectAll().where("trip_id", "=", fee).executeTakeFirstOrThrow();
    await sim.db.transaction().execute((trx) => writeSellerSnapshot(trx, row, sim.clock.now));
    expect((await sim.db.selectFrom("trip_seller_snapshots").select("seller_type").where("trip_id", "=", fee).executeTakeFirstOrThrow()).seller_type).toBe("movera");
    expect((await invoiceOf(rider, fee)).body).toMatchObject({ reason: "no_invoice_for_trip" });
    // A no-show fee the driver gets a share of: his fleet sells it (an invoice is possible), line type no_show.
    const shared = await insertTrip(sim.db, rider.id, { status: "no_show", driverId: near.id });
    const noShow = { ...cancellation, feeKind: "no_show", driverShare: { amountMinor: 2500, currency: "SEK" } };
    await sim.db.updateTable("trips").set({ zone_id: "Z001", ended_at: sim.clock.now, cancellation: JSON.stringify(noShow), fare_minor: 5000, fare_lines: JSON.stringify([{ code: "cancel_fee", amount: { amountMinor: 5000, currency: "SEK" } }]) } as never).where("trip_id", "=", shared).execute();
    const sharedRow = await sim.db.selectFrom("trips").selectAll().where("trip_id", "=", shared).executeTakeFirstOrThrow();
    await sim.db.transaction().execute((trx) => writeSellerSnapshot(trx, sharedRow, sim.clock.now));
    const s = await sim.db.selectFrom("trip_seller_snapshots").select(["seller_type", "seller_id", "lines", "fee"]).where("trip_id", "=", shared).executeTakeFirstOrThrow();
    expect(s).toMatchObject({ seller_type: "fleet", seller_id: fleetId, lines: [{ lineType: "no_show", amountMinor: 5000 }], fee: { feeKind: "no_show", driverShareMinor: 2500 } });
    // The settings route: reason needed, a country without invoices is unknown.
    expect((await admin.send("PUT", "/admin/invoice-settings/SE", { ...(await admin.get("/admin/invoice-settings/SE")).body, reason: " " })).status).toBe(400);
    expect((await admin.get("/admin/invoice-settings/TN")).status).toBe(404);
    expect(await sql`SELECT 1`.execute(sim.db)).toBeDefined();
  });
});
