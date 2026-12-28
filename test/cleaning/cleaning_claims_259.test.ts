import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cleaningClaimsProblem } from "../../src/cleaning/settings.js";
import { payoutLines } from "../../src/admin/payouts.js";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { cleaningClaimsJob } from "../../src/cleaning/service.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { newKey, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { insertTrip } from "../support/seed.js";
import { cardFake } from "../payments/cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * v0.18.259 (contract.json#cleaningClaims; owner decisions 185-188; MONEY): after a finished ride the driver asks for a
 * cleaning fee (photos, words, an amount); support approves an amount or refuses; the customer sees an approved claim and
 * pays with her own tap or says "I don't agree". Nothing is ever charged by itself. Both zone switches are off by default.
 * Red on server main 412d25e2 (+ the 0.18.259 contract copy): none of this exists there.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let other: Rider;
let driver: Driver;
let otherDriver: Driver;
let owner: Admin;
let finance: Admin;
let elsewhere: Admin;
const H = 3_600_000;
const db = () => sim.database.db;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const pm = () => `pm_card__${rider.id}`;
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 3)]);

async function setClaims(value: Json | undefined) {
  // L 17:38: an admin cannot publish chargeOn true until the payout part is released (cleaning/chargeNotReleased.ts).
  // These tests stand for after the release: they publish chargeOn false and then write true straight in the live row.
  const charge = value !== undefined && value["chargeOn"] === true;
  await sim.publish(owner, "pricing", "Z001", (d) => {
    const fees = { ...(d["fees"] as Json) };
    if (value === undefined) delete fees["cleaningClaims"];
    else fees["cleaningClaims"] = charge ? { ...value, chargeOn: false } : value;
    return { ...d, fees };
  });
  if (charge) {
    await db().updateTable("config_live").set({ document: sql`jsonb_set(document, '{fees,cleaningClaims,chargeOn}', 'true')` }).where("doc", "=", "pricing").where("zone_id", "=", "Z001").execute();
    forgetLiveDocuments();
  }
}

/** A completed card ride of `rider` driven by `driver`, ended `endedHoursAgo` ago, in zone Z001 (SEK). */
async function finishedTrip(o: { endedHoursAgo?: number; status?: string; driverId?: string; riderId?: string } = {}): Promise<string> {
  const riderId = o.riderId ?? rider.id;
  // One live trip per rider: earlier test trips are ended first.
  await db().updateTable("trips").set({ status: "completed" }).where("rider_id", "=", riderId).where("status", "not in", ["completed", "cancelled_by_rider", "cancelled_by_driver", "cancelled_by_admin", "cancelled_by_system", "no_show", "expired", "failed"]).execute();
  const tripId = await insertTrip(db(), riderId, { status: o.status ?? "completed", driverId: o.driverId ?? driver.id });
  const ended = new Date(sim.clock.now.getTime() - (o.endedHoursAgo ?? 1) * H);
  await db().updateTable("trips").set({ zone_id: "Z001", payment_method: "card", payment_method_id: riderId === rider.id ? pm() : null, ended_at: o.status && o.status !== "completed" ? null : ended }).where("trip_id", "=", tripId).execute();
  return tripId;
}

type Part = { name: string; value: string } | { name: string; file: Buffer; type: string; filename: string };
async function upload(tripId: string, parts: Part[], o: { token?: string; key?: string | null } = {}) {
  const form = new FormData();
  for (const p of parts) {
    if ("file" in p) form.append(p.name, new Blob([p.file], { type: p.type }), p.filename);
    else form.append(p.name, p.value);
  }
  const headers: Record<string, string> = { authorization: `Bearer ${o.token ?? driver.token}` };
  if (o.key !== null) headers["idempotency-key"] = o.key ?? newKey("clean");
  const res = await fetch(`${sim.base}/driver/trips/${tripId}/cleaning-claim`, { method: "POST", headers, body: form });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Json };
}
const photo = (file: Buffer = JPEG, type = "image/jpeg"): Part => ({ name: "photos", file, type, filename: "seat.jpg" });
const ask = (tripId: string, amount = 50_000, extra: Part[] = [photo()]) => upload(tripId, [{ name: "amountMinor", value: String(amount) }, { name: "words", value: "Vomit on the back seat" }, ...extra]);
async function readPhoto(url: string, token: string) {
  const res = await fetch(`${sim.base.replace(/\/api\/v1$/, "")}${url}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: res.status, type: res.headers.get("content-type"), bytes: Buffer.from(await res.arrayBuffer()) };
}
const claimRow = (claimId: string) => db().selectFrom("cleaning_claims").selectAll().where("claim_id", "=", claimId).executeTakeFirstOrThrow();

/** Asks and approves a claim of `amount` approved at `approved`. */
async function approvedClaim(approved = 30_000): Promise<{ tripId: string; claimId: string }> {
  const tripId = await finishedTrip();
  const asked = await ask(tripId, 50_000);
  expect(asked.status).toBe(201);
  const claimId = asked.body["claimId"] as string;
  const ok = await finance.post(`/admin/cleaning-claims/${claimId}/approve`, { amountMinor: approved, note: "photos show it" });
  expect(ok.status).toBe(200);
  return { tripId, claimId };
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  other = await sim.rider(1);
  driver = await sim.driver(0, PLACES.nearSergels);
  otherDriver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
  finance = await sim.admin("finance");
  elsewhere = await sim.admin("finance", ["Z002"]);
  await db().insertInto("rider_cards").values({ payment_method_id: pm(), rider_id: rider.id, brand: "visa", last4: "4242", created_at: sim.clock.now, removed_at: null, consent_at: sim.clock.now }).execute();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await setClaims({ on: true, chargeOn: true, askWithinHours: 24 });
});

describe("the zone setting (pricing document fees.cleaningClaims)", () => {
  it("off by default: without the setting the driver may not ask", async () => {
    await setClaims(undefined);
    const tripId = await finishedTrip();
    const view = await driver.get(`/driver/trips/${tripId}/cleaning-claim`);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ canAsk: false, maxAmount: sek(200_000) });
    expect((await ask(tripId)).body).toMatchObject({ reason: "cleaning_claims_off" });
  });
  it("askWithinHours outside 1-72, or on in a currency without a maximum (TND): refused", async () => {
    expect(cleaningClaimsProblem({ currency: "SEK", fees: { cleaningClaims: { on: true, askWithinHours: 73 } } })).not.toBeNull();
    expect(cleaningClaimsProblem({ currency: "SEK", fees: { cleaningClaims: { on: true, askWithinHours: 0 } } })).not.toBeNull();
    expect(cleaningClaimsProblem({ currency: "TND", fees: { cleaningClaims: { on: true } } })).not.toBeNull();
    expect(cleaningClaimsProblem({ currency: "TND", fees: { cleaningClaims: { on: false } } })).toBeNull();
    expect(cleaningClaimsProblem({ currency: "SEK", fees: { cleaningClaims: { on: true, chargeOn: true, askWithinHours: 72 } } })).toBeNull();
    const draft = await owner.get("/admin/config/pricing?zoneId=Z001");
    const document = { ...draft.body["document"], fees: { ...draft.body["document"]["fees"], cleaningClaims: { on: true, askWithinHours: 99 } } };
    delete document["pickupLock"];
    const put = await owner.put("/admin/config/pricing", { expectedVersion: draft.body["version"], zoneId: "Z001", document });
    expect(put.status).toBe(400);
    expect(put.body["reason"]).toBe("invalid_document");
  });
});

describe("the driver asks", () => {
  it("another driver's trip: 404; an unfinished trip: 409 trip_not_finished", async () => {
    const tripId = await finishedTrip();
    expect((await otherDriver.get(`/driver/trips/${tripId}/cleaning-claim`)).status).toBe(404);
    expect((await upload(tripId, [{ name: "amountMinor", value: "100" }, { name: "words", value: "x" }, photo()], { token: otherDriver.token })).status).toBe(404);
    const cancelled = await finishedTrip({ status: "cancelled_by_rider" });
    expect((await ask(cancelled)).body).toMatchObject({ reason: "trip_not_finished" });
  });

  it("a claim: 201 asked with signed-in photo paths; one per trip; the view shows it", async () => {
    const tripId = await finishedTrip({ endedHoursAgo: 2 });
    const view = await driver.get(`/driver/trips/${tripId}/cleaning-claim`);
    expect(view.body).toMatchObject({ canAsk: true, maxAmount: sek(200_000) });
    expect(new Date(view.body["askUntil"]).getTime()).toBe(sim.clock.now.getTime() + 22 * H);
    const res = await ask(tripId, 50_000, [photo(), photo(PNG, "image/png")]);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ tripId, state: "asked", amountAsked: sek(50_000), words: "Vomit on the back seat" });
    expect(res.body["riderWords"]).toBeUndefined();
    expect(res.body["adminNote"]).toBeUndefined();
    const photos = res.body["photos"] as Json[];
    expect(photos).toHaveLength(2);
    expect(photos[0]!["url"]).toBe(`/api/v1/driver/cleaning-claims/${res.body["claimId"]}/photos/${photos[0]!["photoId"]}`);
    const got = await readPhoto(photos[1]!["url"], driver.token);
    expect(got).toMatchObject({ status: 200, type: "image/png" });
    expect(got.bytes.equals(PNG)).toBe(true);
    expect((await readPhoto(photos[0]!["url"], otherDriver.token)).status).toBe(404);
    const again = await driver.get(`/driver/trips/${tripId}/cleaning-claim`);
    expect(again.body).toMatchObject({ canAsk: false, claim: { claimId: res.body["claimId"], state: "asked" } });
    expect((await ask(tripId)).body).toMatchObject({ reason: "cleaning_claim_exists" });
  });

  it("after askWithinHours from the ride's end: 409 cleaning_claim_too_late", async () => {
    const tripId = await finishedTrip({ endedHoursAgo: 25 });
    expect((await driver.get(`/driver/trips/${tripId}/cleaning-claim`)).body["canAsk"]).toBe(false);
    expect((await ask(tripId)).body).toMatchObject({ reason: "cleaning_claim_too_late" });
  });

  it("the body: over the maximum, no photo, a bad photo, no words, 5 photos, no Idempotency-Key", async () => {
    const tripId = await finishedTrip();
    expect((await ask(tripId, 200_001)).body).toMatchObject({ reason: "cleaning_claim_over_max" });
    expect((await ask(tripId, 100, [])).body).toMatchObject({ reason: "cleaning_claim_photo_required" });
    expect((await ask(tripId, 100, [photo(Buffer.from("just text, not a picture"), "image/jpeg")])).body).toMatchObject({ reason: "cleaning_claim_photo_bad" });
    expect((await upload(tripId, [{ name: "amountMinor", value: "100" }, photo()])).body).toMatchObject({ reason: "cleaning_claim_words_required" });
    const five = await ask(tripId, 100, [photo(), photo(), photo(), photo(), photo()]);
    expect(five.status).toBe(400);
    expect((await upload(tripId, [{ name: "amountMinor", value: "100" }, { name: "words", value: "x" }, photo()], { key: null })).body).toMatchObject({ reason: "idempotency_key_missing" });
    expect(await db().selectFrom("cleaning_claims").select("claim_id").where("trip_id", "=", tripId).execute()).toHaveLength(0);
  });
});

describe("support decides", () => {
  it("list and detail carry maxAmount, zoneId, driverId; another zone's admin sees nothing", async () => {
    const tripId = await finishedTrip();
    const claimId = (await ask(tripId)).body["claimId"] as string;
    const list = await finance.get("/admin/cleaning-claims?state=asked");
    expect(list.status).toBe(200);
    expect((list.body["items"] as Json[]).find((c) => c["claimId"] === claimId)).toMatchObject({ state: "asked", maxAmount: sek(200_000), zoneId: "Z001", driverId: driver.id });
    expect((await finance.get(`/admin/cleaning-claims/${claimId}`)).body).toMatchObject({ claimId, tripId });
    expect((await elsewhere.get(`/admin/cleaning-claims/${claimId}`)).status).toBe(404);
    expect(((await elsewhere.get("/admin/cleaning-claims")).body["items"] as Json[]).some((c) => c["claimId"] === claimId)).toBe(false);
    const photoUrl = ((await finance.get(`/admin/cleaning-claims/${claimId}`)).body["photos"] as Json[])[0]!["url"] as string;
    expect(photoUrl.startsWith(`/api/v1/admin/cleaning-claims/${claimId}/photos/`)).toBe(true);
    expect((await readPhoto(photoUrl, finance.token)).status).toBe(200);
  });

  it("approve: at most min(asked, max); answerBy = now + 7 days; audited; once", async () => {
    const tripId = await finishedTrip();
    const claimId = (await ask(tripId, 50_000)).body["claimId"] as string;
    expect((await finance.post(`/admin/cleaning-claims/${claimId}/approve`, { amountMinor: 50_001 })).body).toMatchObject({ reason: "cleaning_claim_over_max" });
    const ok = await finance.post(`/admin/cleaning-claims/${claimId}/approve`, { amountMinor: 30_000, note: "seen" });
    expect(ok.body).toMatchObject({ state: "approved", amountApproved: sek(30_000), adminNote: "seen" });
    expect(new Date(ok.body["answerBy"]).getTime()).toBe(sim.clock.now.getTime() + 7 * 24 * H);
    const audits = await db().selectFrom("admin_audit").select(["action", "target_id"]).where("target_id", "=", claimId).execute();
    expect(audits.map((a) => a.action)).toContain("cleaning_claim.approve");
    expect((await finance.post(`/admin/cleaning-claims/${claimId}/approve`, { amountMinor: 100 })).body).toMatchObject({ reason: "cleaning_claim_settled" });
  });

  it("refused from asked: final, and the customer never sees it", async () => {
    const tripId = await finishedTrip();
    const claimId = (await ask(tripId)).body["claimId"] as string;
    expect((await finance.post(`/admin/cleaning-claims/${claimId}/refuse`, { note: "" })).status).toBe(400);
    expect((await finance.post(`/admin/cleaning-claims/${claimId}/refuse`, { note: "not dirty" })).body).toMatchObject({ state: "refused" });
    expect(((await rider.get("/rider/cleaning-claims")).body["items"] as Json[]).some((c) => c["claimId"] === claimId)).toBe(false);
    expect((await rider.post(`/rider/cleaning-claims/${claimId}/pay`, {})).status).toBe(404);
  });
});

describe("the customer", () => {
  it("sees a claim only once approved: photos, words, the amount, canPay, canDisagree; not support's note", async () => {
    const tripId = await finishedTrip();
    const claimId = (await ask(tripId)).body["claimId"] as string;
    expect(((await rider.get("/rider/cleaning-claims")).body["items"] as Json[]).some((c) => c["claimId"] === claimId)).toBe(false);
    await finance.post(`/admin/cleaning-claims/${claimId}/approve`, { amountMinor: 30_000, note: "internal" });
    const mine = ((await rider.get("/rider/cleaning-claims")).body["items"] as Json[]).find((c) => c["claimId"] === claimId)!;
    expect(mine).toMatchObject({ state: "approved", amountApproved: sek(30_000), canPay: true, canDisagree: true, words: "Vomit on the back seat" });
    expect(mine["adminNote"]).toBeUndefined();
    expect(mine["maxAmount"]).toBeUndefined();
    expect(typeof mine["rideEndedAt"]).toBe("string");
    const url = (mine["photos"] as Json[])[0]!["url"] as string;
    expect(url.startsWith(`/api/v1/rider/cleaning-claims/${claimId}/photos/`)).toBe(true);
    expect((await readPhoto(url, rider.token)).status).toBe(200);
    expect((await readPhoto(url, other.token)).status).toBe(404);
    expect(((await other.get("/rider/cleaning-claims")).body["items"] as Json[]).length).toBe(0);
    expect((await other.post(`/rider/cleaning-claims/${claimId}/pay`, {})).status).toBe(404);
  });

  it("L 17:38: until the payout part is released, an admin's save or publish of chargeOn true is refused; false is taken", async () => {
    const draft = (await owner.get("/admin/config/pricing?zoneId=Z001")).body as Json;
    const doc = (chargeOn: boolean) => ({ ...(draft["document"] as Json), fees: { ...((draft["document"] as Json)["fees"] as Json), cleaningClaims: { on: true, chargeOn, askWithinHours: 24 } } });
    const refused = await owner.put("/admin/config/pricing", { expectedVersion: draft["version"], zoneId: "Z001", document: doc(true) });
    expect(refused.status).toBe(400);
    expect(refused.body["reason"]).toBe("invalid_document");
    expect(String(refused.body["message"])).toContain("Charging a cleaning fee is not on this server yet");
    // A draft already holding true (saved before this rule) is refused at publish too.
    await db().updateTable("config_drafts").set({ document: sql`jsonb_set(document, '{fees,cleaningClaims}', '{"on":true,"chargeOn":true,"askWithinHours":24}')` }).where("doc", "=", "pricing").where("zone_id", "=", "Z001").execute();
    const v = ((await owner.get("/admin/config/pricing?zoneId=Z001")).body as Json)["version"];
    const pub = await owner.post("/admin/config/pricing/publish", { zoneId: "Z001", expectedVersion: v });
    expect(pub.status).toBe(400);
    expect(pub.body["reason"]).toBe("invalid_document");
    const ok = await owner.put("/admin/config/pricing", { expectedVersion: v, zoneId: "Z001", document: doc(false) });
    expect(ok.status).toBe(200);
  });

  it("Pay with chargeOn off: 409 cleaning_charging_off, no Stripe call", async () => {
    const { claimId } = await approvedClaim();
    await setClaims({ on: true, chargeOn: false, askWithinHours: 24 });
    const mine = ((await rider.get("/rider/cleaning-claims")).body["items"] as Json[]).find((c) => c["claimId"] === claimId)!;
    expect(mine["canPay"]).toBe(false);
    expect((await rider.post(`/rider/cleaning-claims/${claimId}/pay`, {})).body).toMatchObject({ reason: "cleaning_charging_off" });
    expect(fake.ops("charge")).toHaveLength(0);
  });

  it("Pay: one charge of amountApproved on the trip's card; paid; ONE cleaning_fee earnings entry, no commission; never twice", async () => {
    const { tripId, claimId } = await approvedClaim(30_000);
    const paid = await rider.post(`/rider/cleaning-claims/${claimId}/pay`, {});
    expect(paid.status).toBe(200);
    expect(paid.body).toMatchObject({ claimId, state: "paid", canPay: false });
    const charges = fake.ops("charge");
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({ amountMinor: 30_000, currency: "SEK", paymentMethodId: pm(), offSession: false, metadata: { purpose: "cleaning_fee", claimId, riderId: rider.id } });
    const entries = await db().selectFrom("earnings_entries").selectAll().where("trip_id", "=", tripId).where("kind", "=", "cleaning_fee" as never).execute();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ driver_id: driver.id, amount_minor: "30000", commission_minor: "0", currency: "SEK" });
    expect((await rider.post(`/rider/cleaning-claims/${claimId}/pay`, {})).body).toMatchObject({ reason: "cleaning_claim_settled" });
    expect(fake.ops("charge")).toHaveLength(1);
    expect((await driver.get(`/driver/trips/${tripId}/cleaning-claim`)).body["claim"]).toMatchObject({ state: "paid" });
  });

  it("the same Idempotency-Key again: the same answer, no second charge", async () => {
    const { claimId } = await approvedClaim();
    const key = newKey("pay");
    expect((await rider.post(`/rider/cleaning-claims/${claimId}/pay`, {}, key)).body["state"]).toBe("paid");
    const again = await rider.post(`/rider/cleaning-claims/${claimId}/pay`, {}, key);
    expect(again.status).toBe(200);
    expect(again.body["state"]).toBe("paid");
    expect(fake.ops("charge")).toHaveLength(1);
  });

  it("two Pays at the same moment (the same key, and a second press with another key): ONE charge", async () => {
    const { tripId, claimId } = await approvedClaim(30_000);
    const key = newKey("pay");
    const answers = await Promise.all([
      rider.post(`/rider/cleaning-claims/${claimId}/pay`, {}, key),
      rider.post(`/rider/cleaning-claims/${claimId}/pay`, {}, key),
      rider.post(`/rider/cleaning-claims/${claimId}/pay`, {}),
      rider.post(`/rider/cleaning-claims/${claimId}/pay`, {}),
    ]);
    // Each press is paid, already settled, or asked to try again in a moment; never a second charge.
    for (const a of answers) expect([200, 409, 503]).toContain(a.status);
    expect(answers.some((a) => a.status === 200 && a.body["state"] === "paid")).toBe(true);
    expect(fake.ops("charge")).toHaveLength(1);
    expect((await claimRow(claimId)).state).toBe("paid");
    expect(await db().selectFrom("earnings_entries").select("entry_id").where("trip_id", "=", tripId).where("kind", "=", "cleaning_fee" as never).execute()).toHaveLength(1);
  });

  /** L (1): the charge went through but the server stopped before "claim paid" (try done, claim still approved, no entry). */
  async function stoppedAfterCharge(): Promise<{ tripId: string; claimId: string }> {
    const c = await approvedClaim(30_000);
    expect((await rider.post(`/rider/cleaning-claims/${c.claimId}/pay`, {})).body["state"]).toBe("paid");
    await db().updateTable("cleaning_claims").set({ state: "approved", paid_at: null, paid_intent_id: null }).where("claim_id", "=", c.claimId).execute();
    await db().deleteFrom("earnings_entries").where("trip_id", "=", c.tripId).where("kind", "=", "cleaning_fee" as never).execute();
    expect(await db().selectFrom("card_ops").select("status").where("ref_id", "=", c.claimId).execute()).toEqual([{ status: "done" }]);
    return c;
  }
  it("a stop between the charge and 'claim paid': her next Pay books it as paid, NO second charge", async () => {
    const { tripId, claimId } = await stoppedAfterCharge();
    const again = await rider.post(`/rider/cleaning-claims/${claimId}/pay`, {});
    expect(again.status).toBe(200);
    expect(again.body["state"]).toBe("paid");
    expect(fake.ops("charge")).toHaveLength(1);
    expect(await db().selectFrom("earnings_entries").select("amount_minor").where("trip_id", "=", tripId).where("kind", "=", "cleaning_fee" as never).execute()).toEqual([{ amount_minor: "30000" }]);
  });
  it("a stop between the charge and 'claim paid': the card job repairs it by itself, NO charge", async () => {
    const { tripId, claimId } = await stoppedAfterCharge();
    await cardJobRun(db(), sim.clock.now);
    expect((await claimRow(claimId)).state).toBe("paid");
    expect(fake.ops("charge")).toHaveLength(1);
    expect(await db().selectFrom("earnings_entries").select("amount_minor").where("trip_id", "=", tripId).where("kind", "=", "cleaning_fee" as never).execute()).toEqual([{ amount_minor: "30000" }]);
  });
  it("L (1, part 2): a stop, NO second tap, the job runs after answerBy: paid, one driver line, no 'no answer' alert", async () => {
    const { tripId, claimId } = await stoppedAfterCharge();
    await db().updateTable("cleaning_claims").set({ answer_by: new Date(sim.clock.now.getTime() - 1000) }).where("claim_id", "=", claimId).execute();
    await cardJobRun(db(), new Date(sim.clock.now.getTime() + 8 * 24 * H));
    expect((await claimRow(claimId)).state).toBe("paid");
    expect(await db().selectFrom("earnings_entries").select("amount_minor").where("trip_id", "=", tripId).where("kind", "=", "cleaning_fee" as never).execute()).toEqual([{ amount_minor: "30000" }]);
    expect(await db().selectFrom("card_alerts").select("alert_key").where("alert_key", "=", `cleaning_no_answer:${claimId}`).execute()).toHaveLength(0);
    expect(fake.ops("charge")).toHaveLength(1);
    expect((await finance.post(`/admin/cleaning-claims/${claimId}/refuse`, { note: "no" })).body["reason"]).toBe("cleaning_claim_settled");
  });

  it("L small: a refused claim with a finished charge leaves the job's repair list once its alert is raised (never blocks others)", async () => {
    // A: refused while its charge went through (alerted, never booked). B: a normal stop after the charge.
    const a = await stoppedAfterCharge();
    await db().updateTable("cleaning_claims").set({ state: "refused" }).where("claim_id", "=", a.claimId).execute();
    const b = await stoppedAfterCharge();
    await db().updateTable("card_ops").set({ created_at: new Date(sim.clock.now.getTime() + 1000) }).where("ref_id", "=", b.claimId).execute();
    // One claim per run: the first run raises A's alert, the second must reach B.
    await cleaningClaimsJob(db(), fake.api.card!, sim.clock.now, 1);
    expect(await db().selectFrom("card_alerts").select("alert_key").where("alert_key", "=", `cleaning_paid_after_refusal:${a.claimId}`).execute()).toHaveLength(1);
    await cleaningClaimsJob(db(), fake.api.card!, sim.clock.now, 1);
    expect((await claimRow(b.claimId)).state).toBe("paid");
    expect((await claimRow(a.claimId)).state).toBe("refused");
  });

  it("L (3): a charge call still in flight: support's refuse waits (503, nothing changed); a dead one is closed first", async () => {
    const { claimId } = await approvedClaim(30_000);
    await rider.post(`/rider/cleaning-claims/${claimId}/disagree`, {});
    // Her earlier Pay tap whose charge call has not answered yet (pending, no Stripe id, its lease alive).
    await db().insertInto("card_ops").values({ op_key: `cleaning:${claimId}:pay:1`, kind: "charge", ref_id: claimId, status: "pending", stripe_id: null, result: null, payload: JSON.stringify({ amountMinor: 30_000, currency: "SEK", customerId: "cus_x", paymentMethodId: pm(), riderId: rider.id }), created_at: sim.clock.now, done_at: null, lease_until: new Date(sim.clock.now.getTime() + 60_000) } as never).execute();
    const busy = await finance.post(`/admin/cleaning-claims/${claimId}/refuse`, { note: "no" });
    expect(busy.status).toBe(503);
    expect((await claimRow(claimId)).state).toBe("disagreed");
    // The call died (lease over) and Stripe has no such payment: the try is closed, then the refuse goes through.
    await db().updateTable("card_ops").set({ lease_until: new Date(sim.clock.now.getTime() - 1000) } as never).where("op_key", "=", `cleaning:${claimId}:pay:1`).execute();
    expect((await finance.post(`/admin/cleaning-claims/${claimId}/refuse`, { note: "no" })).body["state"]).toBe("refused");
    expect((await db().selectFrom("card_ops").select("status").where("op_key", "=", `cleaning:${claimId}:pay:1`).executeTakeFirstOrThrow()).status).toBe("declined");
    expect(fake.ops("charge")).toHaveLength(0);
  });

  it("the bank check: 402 with the intent id only; the secret from /rider/cards/intents; Pay again uses the waiting intent", async () => {
    const { claimId } = await approvedClaim(30_000);
    fake.state.chargeRequiresAction = true;
    const first = await rider.post(`/rider/cleaning-claims/${claimId}/pay`, {});
    expect(first.status).toBe(402);
    expect(first.body["reason"]).toBe("payment_action_required");
    const details = first.body["details"] as string[];
    expect(details).toHaveLength(1);
    const pi = details[0]!.replace("paymentIntentId:", "");
    expect(JSON.stringify(first.body)).not.toContain("secret");
    const intent = await rider.get(`/rider/cards/intents/${pi}`);
    expect(intent.status).toBe(200);
    expect(intent.body["clientSecret"]).toBe(`${pi}_secret`);
    expect((await other.get(`/rider/cards/intents/${pi}`)).status).toBe(404);
    fake.finishCharge3ds(pi);
    const second = await rider.post(`/rider/cleaning-claims/${claimId}/pay`, {});
    expect(second.status).toBe(200);
    expect(second.body["state"]).toBe("paid");
    expect(fake.ops("charge")).toHaveLength(1);
  });

  it("a bank check the customer finished but never came back from: the card job records it as paid", async () => {
    const { tripId, claimId } = await approvedClaim(30_000);
    fake.state.chargeRequiresAction = true;
    const first = await rider.post(`/rider/cleaning-claims/${claimId}/pay`, {});
    const pi = (first.body["details"] as string[])[0]!.replace("paymentIntentId:", "");
    fake.finishCharge3ds(pi);
    await cardJobRun(db(), new Date(sim.clock.now.getTime() + 2 * H));
    expect((await claimRow(claimId)).state).toBe("paid");
    expect(await db().selectFrom("earnings_entries").select("entry_id").where("trip_id", "=", tripId).where("kind", "=", "cleaning_fee" as never).execute()).toHaveLength(1);
  });

  it("a declined card: 402 payment_declined, the claim stays approved; no card at all: 409 cleaning_no_card", async () => {
    const { claimId } = await approvedClaim();
    fake.state.declineCharge = true;
    expect((await rider.post(`/rider/cleaning-claims/${claimId}/pay`, {})).body).toMatchObject({ reason: "payment_declined" });
    expect((await claimRow(claimId)).state).toBe("approved");
    fake.state.declineCharge = false;
    await db().updateTable("trips").set({ payment_method_id: null }).where("trip_id", "=", (await claimRow(claimId)).trip_id).execute();
    await db().updateTable("rider_cards").set({ removed_at: sim.clock.now }).where("rider_id", "=", rider.id).execute();
    try {
      expect((await rider.post(`/rider/cleaning-claims/${claimId}/pay`, {})).body).toMatchObject({ reason: "cleaning_no_card" });
    } finally {
      await db().updateTable("rider_cards").set({ removed_at: null }).where("rider_id", "=", rider.id).execute();
    }
  });

  it("I don't agree: once, back to support with her words; support upholds; she may still pay by her own tap", async () => {
    const { claimId } = await approvedClaim(30_000);
    const no = await rider.post(`/rider/cleaning-claims/${claimId}/disagree`, { words: "It was already dirty" });
    expect(no.body).toMatchObject({ state: "disagreed", canDisagree: false, canPay: false });
    expect((await rider.post(`/rider/cleaning-claims/${claimId}/disagree`, {})).body).toMatchObject({ reason: "cleaning_claim_settled" });
    expect((await finance.get(`/admin/cleaning-claims/${claimId}`)).body).toMatchObject({ state: "disagreed", riderWords: "It was already dirty" });
    const upheld = await finance.post(`/admin/cleaning-claims/${claimId}/approve`, { amountMinor: 20_000 });
    expect(upheld.body).toMatchObject({ state: "upheld", amountApproved: sek(20_000) });
    expect(fake.ops("charge")).toHaveLength(0);
    const mine = ((await rider.get("/rider/cleaning-claims")).body["items"] as Json[]).find((c) => c["claimId"] === claimId)!;
    expect(mine).toMatchObject({ state: "upheld", canPay: true, canDisagree: false });
    expect(mine["riderWords"]).toBeUndefined();
    expect((await rider.post(`/rider/cleaning-claims/${claimId}/pay`, {})).body["state"]).toBe("paid");
    expect(fake.ops("charge")[0]).toMatchObject({ amountMinor: 20_000 });
  });

  it("no answer by answerBy: no_answer, a staff alert, NEVER charged; support may refuse it then", async () => {
    const { claimId } = await approvedClaim();
    await db().updateTable("cleaning_claims").set({ answer_by: new Date(sim.clock.now.getTime() - 1000) }).where("claim_id", "=", claimId).execute();
    expect((await rider.post(`/rider/cleaning-claims/${claimId}/disagree`, {})).body).toMatchObject({ reason: "cleaning_claim_settled" });
    await cardJobRun(db(), sim.clock.now);
    expect((await claimRow(claimId)).state).toBe("no_answer");
    expect(await db().selectFrom("card_alerts").select("alert_key").where("alert_key", "=", `cleaning_no_answer:${claimId}`).execute()).toHaveLength(1);
    expect(fake.ops("charge")).toHaveLength(0);
    expect((await finance.post(`/admin/cleaning-claims/${claimId}/refuse`, { note: "let it go" })).body["state"]).toBe("refused");
    const mine = ((await rider.get("/rider/cleaning-claims")).body["items"] as Json[]).find((c) => c["claimId"] === claimId)!;
    expect(mine).toMatchObject({ state: "refused", canPay: false });
  });
});

describe("the driver's money", () => {
  it("an unpaid claim (asked, approved, disagreed, upheld) is in no payout and no earnings: nothing before she has paid", async () => {
    const { tripId, claimId } = await approvedClaim(30_000);
    await rider.post(`/rider/cleaning-claims/${claimId}/disagree`, {});
    await finance.post(`/admin/cleaning-claims/${claimId}/approve`, { amountMinor: 20_000 });
    const entries = await db().selectFrom("earnings_entries").select(["kind", "amount_minor"]).where("trip_id", "=", tripId).execute();
    expect(entries.filter((e) => (e.kind as string) === "cleaning_fee")).toHaveLength(0);
    expect(payoutLines(entries.map((e) => ({ kind: e.kind, amountMinor: Number(e.amount_minor), cashMinor: 0, waitingMinor: 0 }))).amountMinor).toBe(0);
  });
  it("a paid claim: ONE payout line cleaning_fee with the whole amount, in the total once", async () => {
    const { tripId, claimId } = await approvedClaim(30_000);
    await rider.post(`/rider/cleaning-claims/${claimId}/pay`, {});
    const entries = await db().selectFrom("earnings_entries").select(["kind", "amount_minor"]).where("trip_id", "=", tripId).execute();
    const out = payoutLines(entries.map((e) => ({ kind: e.kind, amountMinor: Number(e.amount_minor), cashMinor: 0, waitingMinor: 0 })));
    expect(out.lines.filter((l) => l.code === "cleaning_fee")).toEqual([{ code: "cleaning_fee", amountMinor: 30_000 }]);
    expect(out.amountMinor).toBe(30_000);
  });
  it("L medium: a real payout (POST /admin/payouts): its AMOUNT is what the rides make plus the paid fee, ONCE; an unpaid claim adds nothing", async () => {
    const paid = await approvedClaim(30_000);
    await rider.post(`/rider/cleaning-claims/${paid.claimId}/pay`, {});
    await approvedClaim(20_000); // approved, never paid: no entry, nothing in the payout
    await sim.advance(1);
    // The payout covers entries up to now; earlier tests' jobs ran days ahead and booked theirs later (not in this one).
    const open = await db().selectFrom("earnings_entries").select(["kind", "amount_minor", "cash_minor", "trip_id"]).where("driver_id", "=", driver.id).where("payout_id", "is", null).where("at", "<", sim.clock.now).execute();
    const later = await db().selectFrom("earnings_entries").select(["kind", "amount_minor"]).where("driver_id", "=", driver.id).where("payout_id", "is", null).where("at", ">=", sim.clock.now).execute();
    const fees = open.filter((e) => (e.kind as string) === "cleaning_fee");
    expect(fees.filter((e) => e.trip_id === paid.tripId).map((e) => Number(e.amount_minor))).toEqual([30_000]);
    const feeSum = fees.reduce((sum, e) => sum + Number(e.amount_minor), 0);
    const withoutFees = payoutLines(open.filter((e) => (e.kind as string) !== "cleaning_fee").map((e) => ({ kind: e.kind, amountMinor: Number(e.amount_minor), cashMinor: Number(e.cash_minor ?? 0), waitingMinor: 0 }))).amountMinor;
    const from = new Date(sim.clock.now.getTime() - 365 * 86_400_000).toISOString();
    const made = await owner.post("/admin/payouts", { driverId: driver.id, from, to: sim.clock.now.toISOString(), approvalAware: true });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const row = await db().selectFrom("payouts").select(["payout_id", "amount_minor", "lines"]).where("driver_id", "=", driver.id).where("currency", "=", "SEK").orderBy("created_at", "desc").executeTakeFirstOrThrow();
    expect(Number(row.amount_minor)).toBe(withoutFees + feeSum);
    const lines = (typeof row.lines === "string" ? JSON.parse(row.lines) : row.lines) as { code: string; amountMinor: number }[];
    expect(lines.filter((l) => l.code === "cleaning_fee")).toEqual([{ code: "cleaning_fee", amountMinor: feeSum }]);
    // Once: the entry is now in that payout, and a second payout over the same time has nothing to pay.
    expect((await db().selectFrom("earnings_entries").select("payout_id").where("trip_id", "=", paid.tripId).where("kind", "=", "cleaning_fee" as never).executeTakeFirstOrThrow()).payout_id).toBe(row.payout_id);
    // The entries dated after the payout's end are still open, waiting for the next payout.
    expect((await db().selectFrom("earnings_entries").select("entry_id").where("driver_id", "=", driver.id).where("payout_id", "is", null).execute()).length).toBe(later.length);
    const again = await owner.post("/admin/payouts", { driverId: driver.id, from, to: sim.clock.now.toISOString(), approvalAware: true });
    expect(again.status).toBe(409);
    expect(again.body["reason"]).toBe("nothing_to_pay");
  });

  it("L small (v0.18.263): the payout breakdown shows the paid fee as cleaningFee, never under rides; the income statement has cleaningFees", async () => {
    const paid = await approvedClaim(25_000);
    await rider.post(`/rider/cleaning-claims/${paid.claimId}/pay`, {});
    await sim.advance(1);
    const from = new Date(sim.clock.now.getTime() - 365 * 86_400_000).toISOString();
    const made = await owner.post("/admin/payouts", { driverId: driver.id, from, to: sim.clock.now.toISOString(), approvalAware: true });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const payoutId = made.body["payoutId"] as string;
    const inIt = await db().selectFrom("earnings_entries").select(["kind", "amount_minor"]).where("payout_id", "=", payoutId).execute();
    const fees = inIt.filter((e) => (e.kind as string) === "cleaning_fee").reduce((sum, e) => sum + Number(e.amount_minor), 0);
    const rides = inIt.filter((e) => !["cleaning_fee", "tip", "paid_to_movera"].includes(e.kind as string)).reduce((sum, e) => sum + Number(e.amount_minor), 0);
    expect(fees).toBeGreaterThanOrEqual(25_000);
    const breakdown = made.body["breakdown"] as Json;
    expect(breakdown["cleaningFee"]).toEqual(sek(fees));
    expect(breakdown["rides"]).toEqual(sek(rides));
    // The income statement of the year: the payee's row has cleaningFees, inside netEarnings as before.
    const year = sim.clock.now.getUTCFullYear();
    const all = await db().selectFrom("earnings_entries").select(["amount_minor", "at"]).where("driver_id", "=", driver.id).where("kind", "=", "cleaning_fee" as never).execute();
    const yearFees = all.filter((e) => new Date(e.at).getUTCFullYear() === year).reduce((sum, e) => sum + Number(e.amount_minor), 0);
    const income = await owner.get(`/admin/finance/driver-income?year=${year}`);
    expect(income.status, JSON.stringify(income.body)).toBe(200);
    // The payee may be his own one-person company: the row is found by its drivers.
    const mine = (r: Json) => (r["driverIds"] as string[] | undefined)?.includes(driver.id) && r["currency"] === "SEK";
    const row = (income.body["items"] as Json[]).find(mine);
    expect(row, JSON.stringify(income.body["items"])).toBeDefined();
    expect(row!["cleaningFees"]).toEqual(sek(yearFees));
    // A payee without a paid fee has no cleaningFees (only sent when not 0).
    const others = (income.body["items"] as Json[]).filter((r) => !mine(r));
    for (const r of others) expect(r).not.toHaveProperty("cleaningFees");
  });

  it("the driver's earnings history counts a paid fee (the trip's earned), never an unpaid one", async () => {
    const paid = await approvedClaim(30_000);
    await rider.post(`/rider/cleaning-claims/${paid.claimId}/pay`, {});
    const unpaid = await approvedClaim(20_000);
    const items = (await driver.get("/driver/trips?limit=50")).body["items"] as Json[];
    expect(items.find((t) => t["tripId"] === paid.tripId)?.["earned"]).toEqual(sek(30_000));
    expect(items.find((t) => t["tripId"] === unpaid.tripId)?.["earned"]).toEqual(sek(0));
    // GET /driver/earnings: the period's net is what the payout pays, the paid fee included once.
    const netOf = async () => ((await driver.get("/driver/earnings?period=day&currency=SEK")).body["periods"] as Json[]).reduce((sum, p) => sum + Number((p["net"] as Json)["amountMinor"]), 0);
    const before = await netOf();
    const third = await approvedClaim(10_000);
    expect(await netOf()).toBe(before);
    await rider.post(`/rider/cleaning-claims/${third.claimId}/pay`, {});
    expect(await netOf()).toBe(before + 10_000);
  });

  it("a paid cleaning_fee entry is in the payout's amount (the driver gets all of it)", () => {
    const out = payoutLines([{ kind: "cleaning_fee", amountMinor: 30_000, cashMinor: 0, waitingMinor: 0 }]);
    expect(out.amountMinor).toBe(30_000);
  });
});
