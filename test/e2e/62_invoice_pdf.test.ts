import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "kysely";
import { newId } from "../../src/ids.js";
import { pdfText } from "../support/pdfText.js";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * Contract v0.18.226 P1b step 2C (contract.json#sellerDetails.invoice.pdf; Fable 2C answers): the PDF siblings of the
 * invoice routes — the rider's own, the admin's (audited) and the admin's credit note; headers (file name = number
 * only, private, no-store); the same invoice and number as the JSON route; JSON 409 errors; the language; nothing stored.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let other: Rider;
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
/** A raw GET (the harness reads JSON only); an expired token is refreshed once, like the apps. */
type Who = { token: string; session: { accessToken: string; refreshToken: string } };
async function raw(who: Who, path: string, again = true): Promise<{ status: number; headers: Headers; bytes: Uint8Array }> {
  const res = await fetch(`${sim.base}${path}`, { headers: { authorization: `Bearer ${who.token}` } });
  const out = { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) };
  if (out.status === 401 && again && json(out.bytes)["reason"] === "token_expired") {
    const refreshPath = (who as unknown as { refreshPath: string }).refreshPath;
    const refreshed = await sim.request("POST", refreshPath, undefined, { refreshToken: who.session.refreshToken }, { key: null });
    who.session = { accessToken: refreshed.body["accessToken"], refreshToken: refreshed.body["refreshToken"] };
    return raw(who, path, false);
  }
  return out;
}
const json = (bytes: Uint8Array) => JSON.parse(Buffer.from(bytes).toString("utf8")) as Json;
const settings = async (change: (s: Json) => Json) => {
  const now = (await admin.get("/admin/invoice-settings/SE")).body;
  const { country: _c, version, updatedAt: _u, ...values } = now as Json;
  return admin.send("PUT", "/admin/invoice-settings/SE", { ...values, ...change(values), expectedVersion: version, reason: "Accountant's answer" });
};

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  other = await sim.rider(1);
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

describe("v0.18.226 invoice PDF routes", () => {
  it("settings unset: the PDF route answers the JSON route's 409, as JSON", async () => {
    const res = await raw(rider, `/trips/${tripId}/invoice.pdf`);
    expect(res.status).toBe(409);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(json(res.bytes)).toMatchObject({ reason: "invoice_vat_rules_missing" });
    expect((await settings(() => ({ lineRules: Object.fromEntries(LINE_TYPES.map((t) => [t, { rule: "country_rate" }])), vatRatePct: 6, invoiceRetentionYears: 7, platformRetentionYears: 10 }))).status).toBe(200);
    const version = (await admin.get(`/admin/fleets/${fleetId}`)).body["fleet"]["version"];
    expect((await admin.send("PUT", `/admin/fleets/${fleetId}/seller-details`, { expectedVersion: version, vatNumber: "SE556036079301", vatRegisteredFrom: "2026-01-01", reason: "Registration certificate" })).status).toBe(200);
  });

  it("the rider's PDF: headers, the Swedish words, the same invoice and number as the JSON route, the same bytes again", async () => {
    const res = await raw(rider, `/trips/${tripId}/invoice.pdf`);
    expect(res.status, Buffer.from(res.bytes).toString("utf8").slice(0, 300)).toBe(200);
    const number = (await rider.get(`/trips/${tripId}/invoice`)).body["invoice"]["number"] as string;
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="${number}.pdf"`);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(Buffer.from(res.bytes.slice(0, 5)).toString()).toBe("%PDF-");
    const { pages, text } = await pdfText(res.bytes);
    expect(pages).toBe(1);
    for (const want of [`Faktura ${number}`, "Mottagare", "Sara", "Säljare (utförare av resan)", "Movera Test AB", "Momsregistreringsnr: SE556036079301", "Bilens registreringsnummer: TST 002",
      "Resa", "6 %", "Totalt inkl. moms", "Betalt i bilen", "Start: Sergels torg", "Slut: Medborgarplatsen"]) expect(text, want).toContain(want);
    expect(await sim.db.selectFrom("ride_invoices").select("number").where("trip_id", "=", tripId).execute()).toHaveLength(1);
    const again = await raw(rider, `/trips/${tripId}/invoice.pdf`);
    expect(Buffer.from(again.bytes).equals(Buffer.from(res.bytes))).toBe(true);
    // Never stored: no table of the invoice keeps bytes.
    const cols = await sql<{ table_name: string }>`SELECT table_name FROM information_schema.columns WHERE table_name IN ('ride_invoices', 'ride_credit_notes', 'trip_seller_snapshots') AND data_type = 'bytea'`.execute(sim.db);
    expect(cols.rows).toEqual([]);
  });

  it("the language: ?lang wins, else the rider's app language; another value is 400", async () => {
    expect((await pdfText((await raw(rider, `/trips/${tripId}/invoice.pdf?lang=en`)).bytes)).text).toContain("Total incl. VAT");
    await sim.db.updateTable("riders").set({ language: "fr" }).where("rider_id", "=", rider.id).execute();
    expect((await pdfText((await raw(rider, `/trips/${tripId}/invoice.pdf`)).bytes)).text).toContain("Total TTC");
    await sim.db.updateTable("riders").set({ language: null }).where("rider_id", "=", rider.id).execute();
    expect((await raw(rider, `/trips/${tripId}/invoice.pdf?lang=de`)).status).toBe(400);
  });

  it("another rider: 404; the admin's PDF is audited with format pdf", async () => {
    expect((await raw(other, `/trips/${tripId}/invoice.pdf`)).status).toBe(404);
    const res = await raw(admin, `/admin/trips/${tripId}/invoice.pdf`);
    expect(res.status).toBe(200);
    expect((await pdfText(res.bytes)).text).toContain("Fakturadatum");
    const rows = await sim.db.selectFrom("admin_audit").select(["action", "detail"]).where("target_id", "=", tripId).where("action", "=", "invoice.download").execute();
    expect(rows.some((r) => (r.detail as Json)["format"] === "pdf")).toBe(true);
  });

  it("the credit note PDF (the admin and the rider of the ride): title, number, the invoice it relates to; audited; an unknown id is 404", async () => {
    const inv = (await rider.get(`/trips/${tripId}/invoice`)).body["invoice"];
    await sim.db.insertInto("refunds").values({ refund_id: newId("rfd"), trip_id: tripId, rider_id: rider.id, currency: "SEK", amount_minor: 1000, reason: "Detour", status: "done", created_by: "test", created_at: new Date(new Date(inv.issuedAt).getTime() + 60_000) } as never).execute();
    const cn = (await admin.get(`/admin/trips/${tripId}/invoice`)).body["creditNotes"][0];
    const res = await raw(admin, `/admin/trips/${tripId}/credit-notes/${cn.creditNoteId}.pdf`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="${cn.number}.pdf"`);
    const { text } = await pdfText(res.bytes);
    for (const want of [`Kreditfaktura ${cn.number}`, `Avser faktura ${inv.number}`, "10,00 kr"]) expect(text, want).toContain(want);
    expect(text).not.toContain("Betalt i bilen");
    const audits = await sim.db.selectFrom("admin_audit").select("action").where("target_id", "=", tripId).where("action", "=", "creditnote.download").execute();
    expect(audits).toHaveLength(1);
    const unknown = await raw(admin, `/admin/trips/${tripId}/credit-notes/rcn_unknown.pdf`);
    expect(unknown.status).toBe(404);
    expect(json(unknown.bytes)).toMatchObject({ reason: "credit_note_not_found" });
    // Job 4 (owner 2026-12-22): the rider downloads the note of his own ride; another rider and an unknown id get 404.
    const own = await raw(rider, `/trips/${tripId}/credit-notes/${cn.creditNoteId}.pdf`);
    expect(own.status).toBe(200);
    expect((await pdfText(own.bytes)).text).toContain(`Kreditfaktura ${cn.number}`);
    expect((await raw(other, `/trips/${tripId}/credit-notes/${cn.creditNoteId}.pdf`)).status).toBe(404);
    const wrong = await raw(rider, `/trips/${tripId}/credit-notes/rcn_unknown.pdf`);
    expect(wrong.status).toBe(404);
    expect(json(wrong.bytes)).toMatchObject({ reason: "credit_note_not_found" });
  });

  it("2C note a: a zone with an empty time zone is a 500 (no default), logged with the trip id and the zone id", async () => {
    const zoneId = (await sim.db.selectFrom("trips").select("zone_id").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).zone_id;
    const zone = await sim.db.selectFrom("zones").select("time_zone").where("zone_id", "=", zoneId).executeTakeFirstOrThrow();
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await sim.db.updateTable("zones").set({ time_zone: "" }).where("zone_id", "=", zoneId).execute();
      expect((await raw(rider, `/trips/${tripId}/invoice.pdf`)).status).toBe(500);
      const logged = spy.mock.calls.map((c) => String(c[0])).find((l) => l.includes("zone has no time zone"));
      expect(logged && JSON.parse(logged)).toMatchObject({ level: "error", tripId, zoneId });
    } finally {
      spy.mockRestore();
      await sim.db.updateTable("zones").set({ time_zone: zone.time_zone }).where("zone_id", "=", zoneId).execute();
    }
  });
});
