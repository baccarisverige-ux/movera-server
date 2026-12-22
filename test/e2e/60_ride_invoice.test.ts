import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { vi } from "vitest";
import { guardSellerSnapshot, invoiceNumberFor, writeSellerSnapshot } from "../../src/finance/invoices.js";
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
const invoiceOf = (who: Rider | Admin, tripId: string) => who.get(`${who === admin ? "/admin" : ""}/trips/${tripId}/invoice`);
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

  it("no invoice in the driver app (owner 2026-12-16): the driver route does not exist, for the driver or the fleet owner", async () => {
    for (const d of [near, owner, other]) expect((await d.get(`/driver/trips/${tripId}/invoice`)).status).toBe(404);
    expect((await rider.get(`/trips/${tripId}/invoice`)).status).toBe(200);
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

describe("v0.18.226 ride invoice: fix round (Fable 2B NO-GO)", () => {
  it("M1: a failing snapshot never breaks the end of a ride; it is logged with the trip id", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await sql`ALTER TABLE trip_seller_snapshots RENAME TO trip_seller_snapshots_off`.execute(sim.db);
    let tripId = "";
    try {
      tripId = await rideDone();
    } finally {
      await sql`ALTER TABLE trip_seller_snapshots_off RENAME TO trip_seller_snapshots`.execute(sim.db);
    }
    const trip = await sim.db.selectFrom("trips").select(["status", "payment_status", "receipt_number"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect(trip).toMatchObject({ status: "completed", payment_status: "captured" });
    expect(trip.receipt_number).toEqual(expect.any(String));
    expect(errors.mock.calls.some((c) => String(c[0]).includes(tripId) && String(c[0]).includes("seller snapshot"))).toBe(true);
    errors.mockRestore();
    expect((await invoiceOf(rider, tripId)).body).toMatchObject({ reason: "no_invoice_for_trip" });
    // Every ending path calls the guarded writer, never the bare one.
    const sites = ["src/trips/ride/finish.ts", "src/trips/ride/cancel.ts", "src/trips/service.ts"].map((f) => readFileSync(f, "utf8"));
    expect(sites.join("\n").match(/await guardSellerSnapshot\(/g)).toHaveLength(5);
    expect(sites.join("\n")).not.toMatch(/await writeSellerSnapshot\(/);
  });

  it("S3: no zone -> no snapshot (no silent default country), the outer transaction stays usable", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const orphan = await insertTrip(sim.db, rider.id, { status: "completed" });
    await sim.db.updateTable("trips").set({ zone_id: "NO_SUCH_ZONE", ended_at: sim.clock.now, fare_lines: JSON.stringify([{ code: "base", amount: { amountMinor: 1000, currency: "SEK" } }]) } as never).where("trip_id", "=", orphan).execute();
    const row = await sim.db.selectFrom("trips").selectAll().where("trip_id", "=", orphan).executeTakeFirstOrThrow();
    const after = await sim.db.transaction().execute(async (trx) => {
      await guardSellerSnapshot(trx, row, sim.clock.now);
      return (await trx.selectFrom("trips").select("trip_id").where("trip_id", "=", orphan).executeTakeFirstOrThrow()).trip_id;
    });
    expect(after).toBe(orphan);
    expect(await sim.db.selectFrom("trip_seller_snapshots").select("trip_id").where("trip_id", "=", orphan).executeTakeFirst()).toBeUndefined();
    expect(errors.mock.calls.some((c) => String(c[0]).includes(orphan))).toBe(true);
    errors.mockRestore();
  });

  it("M2: the seller's VAT data at the ride's end survives the owner's erasure", async () => {
    expect((await admin.send("PUT", `/admin/fleets/${fleetId}/seller-details`, { expectedVersion: await fleetVersion(), vatRegistered: true, vatNumber: "SE556036079301", vatRegisteredFrom: "2026-01-01", reason: "Registered" })).status).toBe(200);
    const ride = await rideDone();
    expect((await sim.db.selectFrom("trip_seller_snapshots").select("seller").where("trip_id", "=", ride).executeTakeFirstOrThrow()).seller).toMatchObject({ vatRegistered: true, vatRegisteredFrom: "2026-01-01", vatNumber: "SE556036079301" });
    // What the erasure of a one-person fleet's owner does (sellerDetails.erase): VAT data and history values blanked.
    await sim.db.updateTable("fleets").set({ vat_number: null, vat_registered: null, vat_registered_from: null }).where("fleet_id", "=", fleetId).execute();
    await sql`UPDATE seller_details_history SET before = jsonb_set(jsonb_set(before, '{address}', '""'), '{vatNumber}', 'null'), after = jsonb_set(jsonb_set(after, '{address}', '""'), '{vatNumber}', 'null'), erased = true WHERE subject_id = ${fleetId}`.execute(sim.db);
    const inv = (await invoiceOf(rider, ride)).body.invoice;
    expect(inv.seller).toMatchObject({ vatRegistered: true, vatNumber: "SE556036079301", name: "Movera Test AB" });
    expect(inv.totals.vatMinor).toBeGreaterThan(0);
    // Put the fleet back for the next tests.
    expect((await admin.send("PUT", `/admin/fleets/${fleetId}/seller-details`, { expectedVersion: await fleetVersion(), vatRegistered: true, vatNumber: "SE556036079301", vatRegisteredFrom: "2026-01-01", reason: "Restore" })).status).toBe(200);
  });

  it("M3: code-less fleets made in the same moment get different, stable number prefixes", async () => {
    const owners = [newId("drv"), newId("drv")];
    for (const [i, id] of owners.entries()) await sim.db.insertInto("drivers").values({ driver_id: id, phone: `+4670174069${i}`, online_since: null, vehicle_id: null, scheduled_rides: null } as never).execute();
    const ids = [newId("flt", sim.clock.now.getTime()), newId("flt", sim.clock.now.getTime())];
    for (const [i, id] of ids.entries()) await sim.db.insertInto("fleets").values({ fleet_id: id, owner_driver_id: owners[i]!, name: `F${i}`, org_number: "556036-0793", address: "A", country: "SE", city_id: "stockholm_lan", zone_id: "Z001", created_at: sim.clock.now, updated_at: sim.clock.now } as never).execute();
    expect(ids[0]!.slice(0, 10)).toBe(ids[1]!.slice(0, 10)); // same time part: the old fallback would have clashed
    const a = await sim.db.transaction().execute((trx) => invoiceNumberFor(trx, ids[0]!));
    const b = await sim.db.transaction().execute((trx) => invoiceNumberFor(trx, ids[1]!));
    expect(a.replace(/-\d+$/, "")).not.toBe(b.replace(/-\d+$/, ""));
    expect(a).toMatch(/-000001$/);
    const a2 = await sim.db.transaction().execute((trx) => invoiceNumberFor(trx, ids[0]!));
    expect(a2.replace(/-\d+$/, "")).toBe(a.replace(/-\d+$/, ""));
    expect(a2).toMatch(/-000002$/);
  });

  it("S1: credit notes never add up to more than the invoice", async () => {
    const ride = await rideDone();
    const inv = (await invoiceOf(rider, ride)).body.invoice;
    const at = (s: number) => new Date(new Date(inv.issuedAt).getTime() + s * 1000);
    await sim.db.insertInto("refunds").values({ refund_id: newId("rfd"), trip_id: ride, rider_id: rider.id, currency: "SEK", amount_minor: inv.totals.amountMinor + 500, reason: "Too much", status: "done", created_by: "test", created_at: at(60) } as never).execute();
    await sim.db.insertInto("refunds").values({ refund_id: newId("rfd"), trip_id: ride, rider_id: rider.id, currency: "SEK", amount_minor: 300, reason: "More", status: "done", created_by: "test", created_at: at(120) } as never).execute();
    const notes = (await invoiceOf(rider, ride)).body.creditNotes as Array<{ totals: { amountMinor: number } }>;
    expect(notes.reduce((s, n) => s + n.totals.amountMinor, 0)).toBe(inv.totals.amountMinor);
    expect(notes).toHaveLength(1);
  });

  it("S4: a seller with no address gets no invoice: 409 invoice_seller_details_missing", async () => {
    await sim.db.updateTable("fleets").set({ address: "" }).where("fleet_id", "=", fleetId).execute();
    const ride = await rideDone();
    await sim.db.updateTable("fleets").set({ address: "Testgatan 1, 151 72 Södertälje" }).where("fleet_id", "=", fleetId).execute();
    const res = await invoiceOf(rider, ride);
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("invoice_seller_details_missing");
  });
});

describe("v0.18.226 ride invoice: only with pickup and a price above 0 (owner 2026-12-16)", () => {
  async function crafted(set: Record<string, unknown>): Promise<string> {
    const id = await insertTrip(sim.db, rider.id, { status: "completed", driverId: near.id });
    await sim.db.updateTable("trips").set({ zone_id: "Z001", ended_at: sim.clock.now, payment_status: "captured", ...set } as never).where("trip_id", "=", id).execute();
    const row = await sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
    await sim.db.transaction().execute((trx) => writeSellerSnapshot(trx, row, sim.clock.now));
    return id;
  }
  const line = (code: string, amountMinor: number, extra: Record<string, unknown> = {}) => ({ code, amount: { amountMinor, currency: "SEK" }, ...extra });

  it("a completed ride: pickedUp and invoiceAvailable true on the rider's receipt", async () => {
    const ride = await rideDone();
    expect((await rider.get(`/trips/${ride}/receipt`)).body).toMatchObject({ pickedUp: true, invoiceAvailable: true });
  });

  it("a cancel fee before pickup, even with a driver share: no invoice, pickedUp false", async () => {
    const fee = await crafted({ status: "cancelled_by_rider", fare_minor: 5000, fare_lines: JSON.stringify([line("cancel_fee", 5000)]), cancellation: JSON.stringify({ actor: "rider", fee: { amountMinor: 5000, currency: "SEK" }, feeKind: "cancel", driverShare: { amountMinor: 2500, currency: "SEK" } }) });
    expect((await invoiceOf(rider, fee)).body).toMatchObject({ reason: "no_invoice_for_trip" });
    expect((await rider.get(`/trips/${fee}/receipt`)).body).toMatchObject({ pickedUp: false, invoiceAvailable: false });
  });

  it("a no-show fee with a driver share: no invoice", async () => {
    const fee = await crafted({ status: "no_show", fare_minor: 5000, fare_lines: JSON.stringify([line("cancel_fee", 5000)]), cancellation: JSON.stringify({ actor: "driver", fee: { amountMinor: 5000, currency: "SEK" }, feeKind: "no_show", driverShare: { amountMinor: 2500, currency: "SEK" } }) });
    expect((await invoiceOf(rider, fee)).body).toMatchObject({ reason: "no_invoice_for_trip" });
  });

  it("a ride with pickup whose price is 0: no invoice", async () => {
    const zero = await crafted({ boarded_at: new Date(sim.clock.now.getTime() - 600_000), fare_minor: 0, fare_lines: JSON.stringify([line("base", 0)]) });
    expect((await invoiceOf(rider, zero)).body).toMatchObject({ reason: "no_invoice_for_trip" });
    expect((await rider.get(`/trips/${zero}/receipt`)).body).toMatchObject({ pickedUp: true, invoiceAvailable: false });
  });

  it("a ride with pickup paid 100 % by a Movera promotion keeps its invoice (price > 0, charged 0)", async () => {
    const promo = await crafted({ boarded_at: new Date(sim.clock.now.getTime() - 600_000), fare_minor: 10000, fare_lines: JSON.stringify([line("base", 10000), line("discount", -10000, { paidBy: "movera" })]) });
    const res = await invoiceOf(rider, promo);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.invoice.totals.amountMinor).toBe(10000);
    expect(res.body.invoice.payment).toMatchObject({ paidByPromotionMinor: 10000, chargedMinor: 0 });
    expect((await rider.get(`/trips/${promo}/receipt`)).body).toMatchObject({ pickedUp: true, invoiceAvailable: true });
  });

  it("2C n1: no line left after the settings' rules: 409 no_invoice_for_trip, no number used", async () => {
    const only = await crafted({ boarded_at: new Date(sim.clock.now.getTime() - 600_000), fare_minor: 5000, fare_lines: JSON.stringify([line("base", 5000)]) });
    const before = await sim.db.selectFrom("seller_invoice_sequences").select("last_number").where("seller_id", "=", fleetId).executeTakeFirstOrThrow();
    const rules = (await admin.get("/admin/invoice-settings/SE")).body["lineRules"] as Json;
    expect((await settings("SE", () => ({ lineRules: { ...rules, base: { rule: "not_on_invoice" } } }))).status).toBe(200);
    const res = await invoiceOf(rider, only);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body["reason"]).toBe("no_invoice_for_trip");
    expect(await sim.db.selectFrom("ride_invoices").select("number").where("trip_id", "=", only).execute()).toHaveLength(0);
    const after = await sim.db.selectFrom("seller_invoice_sequences").select("last_number").where("seller_id", "=", fleetId).executeTakeFirstOrThrow();
    expect(after.last_number).toBe(before.last_number);
    // The rule back: the same trip gets its invoice with the next number.
    expect((await settings("SE", () => ({ lineRules: rules }))).status).toBe(200);
    expect((await invoiceOf(rider, only)).status).toBe(200);
  });

  it("contract 0.18.247: how it was paid is kept as it was when the invoice was made; the receipt shows what was paid later", async () => {
    const at = sim.clock.now;
    const id = await crafted({ boarded_at: new Date(at.getTime() - 600_000), fare_minor: 10000, fare_lines: JSON.stringify([line("base", 10000)]), payment_method: "card", wallet_applied_minor: 2000, card_state: "debt", card_captured_minor: 5000 });
    const op = (key: string, kind: string, ref: string, amountMinor: number) => sim.db.insertInto("card_ops").values({ op_key: `${key}:${id}`, kind, ref_id: ref, status: "done", stripe_id: `pi_${key}_${id}`, result: "{}", payload: JSON.stringify({ amountMinor, paymentIntentId: `pi_${key}_${id}` }), created_at: at, done_at: at } as never).execute();
    await op("cap", "capture", id, 5000);
    await sim.db.insertInto("rider_card_debts").values({ debt_id: `debt_${id}`, rider_id: rider.id, trip_id: id, currency: "SEK", amount_minor: 3000, payment_method_id: null, status: "open", created_at: at } as never).execute();
    const want = { method: "card", balanceMinor: 2000, inCarMinor: 0, cardPaidMinor: 5000, cardOpenMinor: 3000, asOf: at.toISOString() };
    expect((await invoiceOf(rider, id)).body.invoice.payment).toMatchObject(want);
    await op("later", "charge", `debt_${id}`, 3000);
    await sim.db.updateTable("rider_card_debts").set({ status: "paid" }).where("debt_id", "=", `debt_${id}`).execute();
    expect((await invoiceOf(rider, id)).body.invoice.payment).toMatchObject(want);
    const receipt = (await rider.get(`/trips/${id}/receipt`)).body;
    expect([receipt.cardPart.amountMinor, receipt.cardPaid.amountMinor, receipt.cardOpen]).toEqual([8000, 8000, undefined]);
  });

  it("contract 0.18.247: a ride paid in the car with a credit part: two amounts", async () => {
    const id = await crafted({ boarded_at: new Date(sim.clock.now.getTime() - 600_000), fare_minor: 10000, fare_lines: JSON.stringify([line("base", 10000)]), payment_method: "cash", wallet_applied_minor: 4000, cash_collected_minor: 6000 });
    const payment = (await invoiceOf(rider, id)).body.invoice.payment;
    expect(payment).toMatchObject({ method: "cash", balanceMinor: 4000, inCarMinor: 6000, chargedMinor: 10000 });
    expect(payment.cardPaidMinor).toBeUndefined();
  });
});

describe("v0.18.226 admin invoice status (Fable admin plan C): read-only, creates nothing, the create path's decision", () => {
  const statusOf = (id: string) => admin.get(`/admin/trips/${id}/invoice/status`);
  const counts = async () => ({
    invoices: Number((await sim.db.selectFrom("ride_invoices").select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirstOrThrow()).n),
    last: (await sim.db.selectFrom("seller_invoice_sequences").select("last_number").where("seller_id", "=", fleetId).executeTakeFirst())?.last_number ?? null,
    audits: Number((await sim.db.selectFrom("admin_audit").select((eb) => eb.fn.countAll<string>().as("n")).where("action", "in", ["invoice.create", "invoice.download"]).executeTakeFirstOrThrow()).n),
  });

  it("not made yet: exists false, invoiceable true; 3 reads leave invoices, the number series and the audit untouched", async () => {
    const id = await rideDone();
    const before = await counts();
    for (let i = 0; i < 3; i++) {
      const res = await statusOf(id);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ exists: false, creditNotes: 0, invoiceable: true });
    }
    expect(await counts()).toEqual(before);
    // Made: exists with its number and date, no confirm needed any more.
    const made = (await invoiceOf(admin, id)).body["invoice"];
    expect((await statusOf(id)).body).toEqual({ exists: true, number: made.number, issuedAt: made.issuedAt, creditNotes: 0, invoiceable: true });
  });

  it("the same refusals as the create path: settings not complete (with what is missing), no invoice for a ride cancelled before pickup", async () => {
    const id = await rideDone();
    const rules = (await admin.get("/admin/invoice-settings/SE")).body["lineRules"] as Json;
    const { base: _b, ...withoutBase } = rules;
    expect((await settings("SE", () => ({ lineRules: withoutBase }))).status).toBe(200);
    const before = await counts();
    const unset = (await statusOf(id)).body;
    expect(unset).toMatchObject({ exists: false, invoiceable: false, reason: "invoice_vat_rules_missing" });
    expect(unset["details"]).toContain("base");
    expect((await invoiceOf(admin, id)).body).toMatchObject({ reason: "invoice_vat_rules_missing" });
    expect((await settings("SE", () => ({ lineRules: rules }))).status).toBe(200);
    expect(await counts()).toEqual({ ...before, audits: before.audits });
    const { tripId: cancelled } = await rider.book();
    expect((await rider.command(cancelled, "cancel", { reasonCode: "plans_changed" })).status).toBe(200);
    expect((await statusOf(cancelled)).body).toEqual({ exists: false, creditNotes: 0, invoiceable: false, reason: "no_invoice_for_trip" });
  });

  it("riders and drivers cannot read it; an unknown trip is 404", async () => {
    const id = await rideDone();
    expect((await rider.get(`/admin/trips/${id}/invoice/status`)).status).toBe(403);
    expect((await statusOf("trp_unknown")).status).toBe(404);
  });
});
