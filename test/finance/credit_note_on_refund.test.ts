import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { closeFailedRefund } from "../../src/payments/cardRefundOutcome.js";

/**
 * Release 1 integration fix 1 (contract.json#sellerDetails.invoice.creditNotes): a refund done AFTER the invoice was made
 * gets its credit note in the refund's own transaction (createRefund calls the one server function), not only when the
 * invoice is next read. A refund before the invoice still makes no credit note (the invoice shows refundedBefore).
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

  it("a refund before the invoice: no credit note; the invoice shows it as refundedBefore", async () => {
    expect((await settings(() => ({ lineRules: Object.fromEntries(LINE_TYPES.map((t) => [t, { rule: "country_rate" }])), vatRatePct: 6, invoiceRetentionYears: 7, platformRetentionYears: 10 }))).status).toBe(200);
    const fv = (await admin.get(`/admin/fleets/${fleetId}`)).body["fleet"]["version"];
    expect((await admin.send("PUT", `/admin/fleets/${fleetId}/seller-details`, { expectedVersion: fv, vatNumber: "SE556036079301", vatRegisteredFrom: "2026-01-01", reason: "Registration certificate" })).status).toBe(200);
    const before = await admin.tripCommand(tripId, "refund", { expectedVersion: await version(), amount: { amountMinor: 500, currency: "SEK" }, reason: "Detour before the invoice" });
    expect(before.status).toBe(201);
    const inv = await admin.get(`/admin/trips/${tripId}/invoice`);
    expect(inv.status, JSON.stringify(inv.body)).toBe(200);
    expect(inv.body["invoice"]["refundedBeforeMinor"]).toBe(500);
    expect(inv.body["creditNotes"]).toEqual([]);
    expect(await notes()).toEqual([]);
  });

  it("a refund after the invoice: its credit note exists when the refund answers, before any read; a read adds none", async () => {
    await sim.advance(60); // the test clock stands still; "after the invoice" is a later time
    const res = await admin.tripCommand(tripId, "refund", { expectedVersion: await version(), amount: { amountMinor: 1000, currency: "SEK" }, reason: "Detour after the invoice" });
    expect(res.status).toBe(201);
    const made = await notes();
    expect(made).toHaveLength(1);
    expect(made[0]!.refund_id).toBe(res.body["refundId"]);
    const inv = await admin.get(`/admin/trips/${tripId}/invoice`);
    expect(inv.body["creditNotes"]).toHaveLength(1);
    expect(inv.body["creditNotes"][0]["number"]).toBe(made[0]!.number);
    expect(await notes()).toHaveLength(1);
  });

  it("a refund that goes two ways (paid in the car and Movera credit): one credit note for each part, together the whole", async () => {
    const id = await rideDone();
    const t = await sim.db.selectFrom("trips").select(["fare_minor", "currency"]).where("trip_id", "=", id).executeTakeFirstOrThrow();
    const whole = Number(t.fare_minor);
    await sim.db.updateTable("trips").set({ wallet_applied_minor: 4_000, cash_collected_minor: whole - 4_000 }).where("trip_id", "=", id).execute();
    expect((await admin.get(`/admin/trips/${id}/invoice`)).status).toBe(200);
    await sim.advance(60);
    const res = await admin.tripCommand(id, "refund", { expectedVersion: (await admin.trip(id)).version, amount: { amountMinor: whole, currency: "SEK" }, reason: "All back" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const parts = await sim.db.selectFrom("refunds").select(["refund_id", "amount_minor", "destination"]).where("trip_id", "=", id).execute();
    expect(parts.map((p) => [Number(p.amount_minor), p.destination]).sort()).toEqual([[whole - 4_000, null], [4_000, "wallet"]].sort());
    const made = await sim.db.selectFrom("ride_credit_notes").select(["refund_id", "number", "data"]).where("invoice_id", "in", sim.db.selectFrom("ride_invoices").select("invoice_id").where("trip_id", "=", id)).execute();
    expect(made.map((n) => n.refund_id).sort()).toEqual(parts.map((p) => p.refund_id).sort());
    expect(new Set(made.map((n) => n.number)).size).toBe(2);
    expect(made.map((n) => (n.data as { totals: { amountMinor: number } }).totals.amountMinor).sort()).toEqual(parts.map((p) => Number(p.amount_minor)).sort());
  });

  it("a card refund whose card part fails is split in two rows: still ONE credit note, for the whole refund", async () => {
    const id = await rideDone();
    await sim.db.updateTable("trips").set({ payment_method: "card", card_state: "captured", payment_intent_id: `pi_cn_${id}`, cash_collected_minor: null }).where("trip_id", "=", id).execute();
    await sim.db.insertInto("card_ops").values({ op_key: `ride_capture:${id}`, kind: "capture", ref_id: id, status: "done", stripe_id: `pi_cn_${id}`, result: null, payload: JSON.stringify({ paymentIntentId: `pi_cn_${id}`, amountMinor: 10_000 }), created_at: sim.clock.now, done_at: sim.clock.now }).execute();
    await sim.db.insertInto("rider_card_debts").values({ debt_id: `cdb_cn_${id}`, rider_id: rider.id, trip_id: id, currency: "SEK", amount_minor: 3_000, payment_method_id: null, retries: 0, next_retry_at: null, status: "open", created_at: sim.clock.now, paid_at: null }).execute();
    expect((await admin.get(`/admin/trips/${id}/invoice`)).status).toBe(200);
    await sim.advance(60);
    const res = await admin.tripCommand(id, "refund", { expectedVersion: (await admin.trip(id)).version, amount: { amountMinor: 8_000, currency: "SEK" }, reason: "Detour" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const op = await sim.db.selectFrom("card_ops").select("op_key").where("ref_id", "=", id).where("kind", "=", "refund").executeTakeFirstOrThrow();
    await sim.db.transaction().execute((trx) => closeFailedRefund(trx, op.op_key, "expired_or_canceled_card", sim.clock.now));
    expect((await sim.db.selectFrom("refunds").select("amount_minor").where("trip_id", "=", id).execute()).map((r) => Number(r.amount_minor)).sort()).toEqual([3_000, 5_000]);
    await sim.advance(60);
    expect((await admin.get(`/admin/trips/${id}/invoice`)).status, "a later read makes the missing notes").toBe(200);
    const made = await sim.db.selectFrom("ride_credit_notes").select("data").where("invoice_id", "in", sim.db.selectFrom("ride_invoices").select("invoice_id").where("trip_id", "=", id)).execute();
    expect(made.map((n) => (n.data as { totals: { amountMinor: number } }).totals.amountMinor)).toEqual([8_000]);
  });

  it("a trip with no invoice yet: the refund makes no invoice and no credit note", async () => {
    const second = await rideDone();
    const res = await admin.tripCommand(second, "refund", { expectedVersion: (await admin.trip(second)).version, amount: { amountMinor: 300, currency: "SEK" }, reason: "Detour" });
    expect(res.status).toBe(201);
    expect(await sim.db.selectFrom("ride_invoices").select("invoice_id").where("trip_id", "=", second).execute()).toEqual([]);
  });
});
