import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drive, fakeOsrm, PLACES, Sim, until, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Plan job 4 (B6, B7; owner 2026-12-21 and design B 2026-12-22): a refund before the invoice gets its paper too, the invoice
 * never shows a refund, the rider downloads the paper, and a refund and a read at the same moment never lose or double one.
 * Red on b2b9b24 (creditNotes took only refunds with created_at > issued_at; no rider route; no shared lock).
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let admin: Admin;
const LINE_TYPES = ["base", "distance", "time", "fixed_route", "surge", "minimum_adjust", "maximum_adjust", "stops", "extras", "airport", "reservation_fee", "waiting", "stop_waiting", "rider_raise", "app_fee", "pickup_fee", "rounding", "outstanding_fee", "tip", "cancel", "no_show"];

async function rideDone(): Promise<string> {
  await driver.moveTo(PLACES.nearSergels);
  const { tripId } = await rider.book();
  await sim.tick();
  const offer = await driver.offerFor(tripId);
  expect(offer, "setup: the driver gets the offer").toBeDefined();
  expect((await driver.accept(offer!)).status).toBe(200);
  await drive(driver, tripId, "in_trip");
  await sim.advance(60);
  await driver.moveTo(PLACES.medborgar);
  await sim.advance(17 * 60);
  await driver.moveTo(PLACES.medborgar);
  expect((await driver.command(tripId, "complete")).status).toBe(200);
  return tripId;
}
async function refund(tripId: string, amountMinor: number, reasonCode?: string): Promise<string> {
  const res = await admin.tripCommand(tripId, "refund", { expectedVersion: (await admin.trip(tripId)).version, amount: { amountMinor, currency: "SEK" }, reason: "Proof refund", ...(reasonCode ? { reasonCode } : {}) });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["refundId"] as string;
}
async function invoice(tripId: string): Promise<{ invoice: Json; creditNotes: Json[] }> {
  const res = await rider.get(`/trips/${tripId}/invoice`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { invoice: Json; creditNotes: Json[] };
}
const amounts = (notes: Json[]) => notes.map((n) => n["totals"]["amountMinor"] as number).sort((a, b) => a - b);

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  admin = await sim.owner();
  const fleet = await sim.db.selectFrom("fleets").select("fleet_id").executeTakeFirstOrThrow();
  await sim.db.updateTable("fleets").set({ org_number: "556036-0793" }).where("fleet_id", "=", fleet.fleet_id).execute();
  const { country: _c, version, updatedAt: _u, ...values } = (await admin.get("/admin/invoice-settings/SE")).body;
  const saved = await admin.send("PUT", "/admin/invoice-settings/SE", { ...values, lineRules: Object.fromEntries(LINE_TYPES.map((t) => [t, { rule: "country_rate" }])), vatRatePct: 6, invoiceRetentionYears: 7, platformRetentionYears: 10, expectedVersion: version, reason: "Test settings" });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  const fleetVersion = (await admin.get(`/admin/fleets/${fleet.fleet_id}`)).body["fleet"]["version"];
  expect((await admin.send("PUT", `/admin/fleets/${fleet.fleet_id}/seller-details`, { expectedVersion: fleetVersion, vatNumber: "SE556036079301", vatRegisteredFrom: "2026-01-01", reason: "Test details" })).status).toBe(200);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("job 4: every refund gets its own credit note", () => {
  it("partial refunds after the invoice each make one credit note, at once", async () => {
    const tripId = await rideDone();
    const { invoice: inv, creditNotes } = await invoice(tripId);
    expect(creditNotes).toEqual([]);
    await sim.advance(60);
    const a = await refund(tripId, 300);
    await sim.advance(60);
    const b = await refund(tripId, 700);
    const rows = await sim.db.selectFrom("ride_credit_notes").select("refund_id").where("invoice_id", "=", inv["invoiceId"]).execute();
    expect(rows.map((r) => r.refund_id).sort()).toEqual([a, b].sort());
    expect(amounts((await invoice(tripId)).creditNotes)).toEqual([300, 700]);
  });

  it("a refund before the invoice gets its credit note", async () => {
    const tripId = await rideDone();
    const refundId = await refund(tripId, 500);
    await sim.advance(60);
    const view = await invoice(tripId);
    expect(view.creditNotes.map((n) => n["refundId"])).toEqual([refundId]);
  });

  it("a full refund before the invoice (the ride of the real test) gets a credit note of the whole invoice", async () => {
    const tripId = await rideDone();
    await refund(tripId, Number((await admin.trip(tripId))["fare"]["amountMinor"]));
    await sim.advance(60);
    const view = await invoice(tripId);
    expect(amounts(view.creditNotes)).toEqual([view.invoice["totals"]["amountMinor"]]);
  });

  it("partial refunds, two before and one after the invoice, make three credit notes", async () => {
    const tripId = await rideDone();
    await refund(tripId, 200);
    await sim.advance(60);
    await refund(tripId, 300);
    await sim.advance(60);
    await invoice(tripId);
    await sim.advance(60);
    await refund(tripId, 700);
    expect(amounts((await invoice(tripId)).creditNotes)).toEqual([200, 300, 700]);
  });

  it("the invoice data has no refundedBeforeMinor", async () => {
    const tripId = await rideDone();
    await refund(tripId, 500);
    await sim.advance(60);
    expect((await invoice(tripId)).invoice).not.toHaveProperty("refundedBeforeMinor");
  });

  it("a refund started before the invoice and saved after it gets its credit note", async () => {
    const tripId = await rideDone();
    const { version } = await admin.trip(tripId);
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    // Another write holds the trip row for a moment: the refund has its time already and waits for the row.
    const other = sim.db.transaction().execute(async (trx) => {
      await trx.selectFrom("trips").select("trip_id").where("trip_id", "=", tripId).forNoKeyUpdate().executeTakeFirstOrThrow();
      locked();
      await held;
    });
    await isLocked;
    let reading: Promise<unknown> = Promise.resolve();
    const refunding = admin.tripCommand(tripId, "refund", { expectedVersion: version, amount: { amountMinor: 400, currency: "SEK" }, reason: "Proof refund" });
    const blocked = async () => {
      const { rows } = await sim.database.pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%trips%'");
      return rows.length > 0;
    };
    try {
      expect(await until(blocked), "setup: the refund waits for the trip row").toBe(true);
      sim.clock.now = new Date(sim.clock.now.getTime() + 60_000);
      // The first read of the invoice waits for the ride's row too (lockRideForInvoice), behind the refund.
      reading = invoice(tripId);
      reading.catch(() => undefined);
      expect(await until(async () => (await waiting()) === 2), "setup: the invoice waits too").toBe(true);
    } finally {
      release();
      await other;
    }
    const done = await refunding;
    await reading;
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    const row = await sim.db.selectFrom("refunds").select(["status", "created_at"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    const view = await invoice(tripId);
    expect(row.status).toBe("done");
    expect(row.created_at.getTime(), "setup: the refund has the earlier time").toBeLessThan(new Date(view.invoice["issuedAt"]).getTime());
    expect(amounts(view.creditNotes)).toEqual([400]);
  });

  it("the same moment, refund first: the invoice is read while a refund is being saved; one note per refund, no error", async () => {
    const { tripId, earlier } = await withMissingNote();
    // The refund has written its notes and waits for the notice table; it is not committed.
    const { result: view, blocked: done } = await sameMoment("notifications", () => refund(tripId, 200), () => invoice(tripId));
    expect(new Set(view.creditNotes.map((n) => n["refundId"]))).toEqual(new Set([earlier, done]));
    await onceEach(tripId, [earlier, done]);
  });

  it("the same moment, invoice first: a refund arrives while the invoice is being read; the refund is saved with its note", async () => {
    const { tripId, earlier } = await withMissingNote();
    // The admin's read has written the missing note and waits for the audit table; it is not committed.
    const read = async () => {
      const res = await admin.get(`/admin/trips/${tripId}/invoice`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    };
    const { result: done } = await sameMoment("admin_audit", read, () => refund(tripId, 200));
    await onceEach(tripId, [earlier, done]);
  });

  it("the same moment, no invoice yet: the first read and a refund together; the refund has its note", async () => {
    const tripId = await rideDone();
    const { result: view, blocked: done } = await sameMoment("notifications", () => refund(tripId, 200), () => invoice(tripId));
    expect(view.creditNotes.map((n) => n["refundId"])).toEqual([done]);
    await onceEach(tripId, [done]);
  });

  it("the receipt lists the notes that exist and makes none itself", async () => {
    const tripId = await rideDone();
    const listed = async () => (await rider.get(`/trips/${tripId}/receipt`)).body["creditNotes"] as Json[] | undefined;
    const first = await refund(tripId, 200);
    expect(await listed(), "no invoice yet: no list").toBeUndefined();
    expect(await sim.db.selectFrom("ride_invoices").select("invoice_id").where("trip_id", "=", tripId).execute(), "the receipt made no invoice").toEqual([]);
    await invoice(tripId);
    await sim.advance(60);
    const second = await refund(tripId, 300);
    expect((await listed())?.map((n) => [n["refundId"], n["amount"]["amountMinor"]])).toEqual([[first, 200], [second, 300]]);
  });

  it("every refund keeps who carries it: its reason code and the driver's share, so it can be sorted later", async () => {
    const tripId = await rideDone();
    const kept = async (id: string) => {
      const r = await sim.db.selectFrom("refunds").select(["reason_code", "from_driver", "driver_share_minor", "driver_entry_id"]).where("refund_id", "=", id).executeTakeFirstOrThrow();
      return { code: r.reason_code, fromDriver: r.from_driver, share: Number(r.driver_share_minor), entry: r.driver_entry_id !== null };
    };
    for (const code of ["movera_fault", "goodwill"]) expect(await kept(await refund(tripId, 100, code)), code).toEqual({ code, fromDriver: false, share: 0, entry: false });
    const fault = await kept(await refund(tripId, 1000, "driver_fault"));
    expect(fault).toMatchObject({ code: "driver_fault", fromDriver: true, entry: true });
    expect(fault.share).toBeGreaterThan(0);
    expect(fault.share).toBeLessThanOrEqual(1000);
    // An older admin sends no code: the column stays empty and the other two still say that Movera carries it.
    expect(await kept(await refund(tripId, 100))).toEqual({ code: null, fromDriver: false, share: 0, entry: false });
  });

  it("the admin can download the credit note PDF", async () => {
    const { tripId, creditNoteId } = await noted();
    const res = await fetch(`${sim.base}/admin/trips/${tripId}/credit-notes/${creditNoteId}.pdf`, { headers: { authorization: `Bearer ${admin.token}` } });
    expect([res.status, res.headers.get("content-type")]).toEqual([200, "application/pdf"]);
  });

  it("the rider can download the credit note PDF of his own trip", async () => {
    const { tripId, creditNoteId } = await noted();
    const res = await fetch(`${sim.base}/trips/${tripId}/credit-notes/${creditNoteId}.pdf`, { headers: { authorization: `Bearer ${rider.token}` } });
    expect([res.status, res.headers.get("content-type")]).toEqual([200, "application/pdf"]);
  });
});

/** An invoice with one refund that has no credit note yet (an invoice made before this rule). */
async function withMissingNote(): Promise<{ tripId: string; earlier: string }> {
  const tripId = await rideDone();
  await invoice(tripId);
  await sim.advance(60);
  const earlier = await refund(tripId, 100);
  await sim.db.deleteFrom("ride_credit_notes").where("refund_id", "=", earlier).execute();
  await sim.advance(60);
  return { tripId, earlier };
}
const waiting = async () => Number((await sim.database.pool.query("SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows[0].n);
/** `first` runs until it waits for `table`; then `second` starts and waits for `first` (or fails); then both go on. */
async function sameMoment<A, B>(table: "notifications" | "admin_audit", first: () => Promise<A>, second: () => Promise<B>): Promise<{ blocked: A; result: B }> {
  const client = await sim.database.pool.connect();
  let open = true;
  try {
    await client.query("BEGIN");
    await client.query(`LOCK TABLE ${table} IN EXCLUSIVE MODE`);
    const a = first();
    a.catch(() => undefined);
    expect(await until(async () => (await waiting()) === 1), "setup: the first one waits").toBe(true);
    const b = second();
    b.catch(() => undefined);
    expect(await until(async () => (await waiting()) === 2), "setup: the second one waits").toBe(true);
    await client.query("COMMIT");
    open = false;
    const [blocked, result] = await Promise.all([a, b]);
    return { blocked, result };
  } finally {
    if (open) await client.query("ROLLBACK");
    client.release();
  }
}
async function onceEach(tripId: string, refundIds: string[]): Promise<void> {
  const rows = await sim.db.selectFrom("ride_credit_notes").select("refund_id").where("refund_id", "in", sim.db.selectFrom("refunds").select("refund_id").where("trip_id", "=", tripId)).execute();
  expect(rows.map((r) => r.refund_id).sort()).toEqual([...refundIds].sort());
}

/** A ride with an invoice and one credit note made by a refund after it (works today). */
async function noted(): Promise<{ tripId: string; creditNoteId: string }> {
  const tripId = await rideDone();
  await invoice(tripId);
  await sim.advance(60);
  await refund(tripId, 100);
  return { tripId, creditNoteId: (await invoice(tripId)).creditNotes[0]!["creditNoteId"] as string };
}
