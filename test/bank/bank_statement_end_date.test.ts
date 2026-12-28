import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { findCauses } from "../../src/alerts/detector.js";
import { activationBlockers } from "../../src/drivers/readiness.js";
import { offlineIfDocumentsExpired, sweepDocumentExpiry } from "../../src/drivers/reminders.js";
import { newId } from "../../src/ids.js";
import { transferRun } from "../../src/payments/connect.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "../payments/cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";
import { bankApproved, markStatement } from "./bankReviewHelp.js";

/**
 * The owner, 29 October 2026 (Rules decisions/driver-g2.md, item 14): the bank paper does not expire. An end date that
 * stands on a bank statement is read nowhere, and one stored as expired is the clear statement it was. Nothing stored is
 * changed. Every other document expires as before.
 */
const DAY = 86_400_000;
const fake = cardFake();
let sim: Sim;
let driver: Driver;
let staff: Admin;
let owner: Admin;
let rider: Rider;
const db = () => sim.database.db;
const now = () => sim.clock.now;

type Stored = { status: "approved" | "expired" | "in_review" | "rejected"; expires_at: Date | null };
const statement = () => db().selectFrom("documents").select(["document_id", "status", "expires_at", "version"]).where("owner_id", "=", driver.id).where("type", "=", "bank_statement").executeTakeFirstOrThrow();
const put = (type: string, stored: Partial<Stored>) => db().updateTable("documents").set(stored).where("owner_id", "=", driver.id).where("type", "=", type).execute();
const items = async (who: Driver | Admin, path: string) => (await who.get(path)).body["items"] as Json[];
const state = async () => (await driver.get("/driver/bank-details")).body["state"];
const forStaff = async () => (await staff.get(`/admin/drivers/${driver.id}`)).body["bankReview"];
const notices = async () => (await db().selectFrom("notifications").select("kind").where("subject_id", "=", driver.id).where("kind", "in", ["document_expiring", "document_expired"]).execute()).map((n) => n.kind);
async function goOnline() {
  const profile = (await driver.get("/driver/profile")).body;
  const at = { ...PLACES.nearSergels, accuracy: 5, measuredAt: now().toISOString() };
  const res = await driver.post("/driver/availability", { expectedVersion: profile["version"], onlineStatus: "online", location: at });
  return [res.status, res.body["reason"], res.body["details"]];
}
async function payout(amountMinor = 5000): Promise<string> {
  const id = newId("pyt", now().getTime());
  const start = new Date(now().getTime() - 7 * DAY);
  await db().insertInto("payouts").values({ payout_id: id, driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: amountMinor, lines: "[]", trip_count: 1, source: "manual", status: "pending", period_start: start, period_end: now(), created_at: now() }).execute();
  return id;
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api, env: { BANK_DETAILS_KEYS: randomBytes(32).toString("base64"), BANK_DETAILS_HASH_KEY: randomBytes(32).toString("base64") } });
  await bankPayoutsOnEverywhere(db());
  // The owner of a company in Sweden: the bank statement is one of the company's required papers.
  driver = await sim.driver(0, null);
  rider = await sim.rider(0);
  staff = await sim.admin("compliance");
  owner = await sim.owner();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  await sim.advance(60);
  fake.reset();
  setCardStripe(fake.api);
  await db().deleteFrom("document_notices").execute();
  await db().deleteFrom("notifications").where("subject_id", "=", driver.id).execute();
  await db().updateTable("drivers").set({ online_status: "offline", online_since: null }).where("driver_id", "=", driver.id).execute();
  await db().updateTable("documents").set({ status: "approved", expires_at: null }).where("driver_id", "=", driver.id).execute();
  await bankApproved(db(), driver.id, now());
});

describe.each([
  ["an end date that passed", (): Stored => ({ status: "approved", expires_at: new Date(now().getTime() - 3 * DAY) })],
  ["stored as expired", (): Stored => ({ status: "expired", expires_at: new Date(now().getTime() - 3 * DAY) })],
])("a bank statement with %s", (_what, stored) => {
  let before: Awaited<ReturnType<typeof statement>>;
  beforeEach(async () => {
    await put("bank_statement", stored());
    before = await statement();
  });

  it("the hourly job leaves it as it is, and says nothing", async () => {
    await sweepDocumentExpiry(db(), now());
    expect(await statement()).toEqual(before);
    expect(await notices()).toEqual([]);
  });

  it("an approved bank stays approved: by card and by hand the money leaves", async () => {
    await sweepDocumentExpiry(db(), now());
    expect(await state()).toBe("approved");
    const byHand = await payout();
    expect((await owner.post(`/admin/payouts/${byHand}/paid`, {})).status).toBe(200);
    await db().insertInto("driver_payout_accounts").values({ driver_id: driver.id, account_id: "acct_end_date", status: "active", created_at: now(), updated_at: now() }).onConflict((c) => c.doNothing()).execute();
    await payout(7000);
    expect(await transferRun(db(), now())).toBe(1);
    await db().deleteFrom("driver_payout_accounts").where("driver_id", "=", driver.id).execute();
  });

  it("the driver goes online, stays online and gets a ride", async () => {
    await sweepDocumentExpiry(db(), now());
    expect(await goOnline()).toEqual([200, undefined, undefined]);
    expect(await offlineIfDocumentsExpired(db(), now())).toEqual([]);
    const { tripId } = await rider.book();
    await sim.tick();
    expect(await driver.offerFor(tripId)).toBeTruthy();
    expect((await rider.post(`/trips/${tripId}/cancel`, { expectedVersion: (await rider.get(`/trips/${tripId}`)).body["version"], reasonCode: "plans_changed" })).status).toBe(200);
  });

  it("no reminder, and no end date for the driver", async () => {
    await sweepDocumentExpiry(db(), now());
    expect((await items(driver, "/driver/reminders")).filter((r) => r["documentType"] === "bank_statement")).toEqual([]);
    const own = (await items(driver, "/driver/documents")).filter((d) => d["type"] === "bank_statement");
    expect(own).toHaveLength(1);
    expect([own[0]!["status"], own[0]!["expiresAt"]]).toEqual(["approved", undefined]);
    const summary = ((await driver.get("/driver/profile")).body["documents"] as Json[]).find((d) => d["type"] === "bank_statement")!;
    expect([summary["status"], summary["expiresAt"]]).toEqual(["approved", undefined]);
  });

  it("no end date for staff either: the driver's page, the bank's state, the alerts, the approval of the account", async () => {
    await sweepDocumentExpiry(db(), now());
    const seen = ((await staff.get(`/admin/drivers/${driver.id}`)).body["documents"] as Json[]).find((d) => d["type"] === "bank_statement")!;
    expect([seen["status"], seen["expiresAt"]]).toEqual(["approved", undefined]);
    expect(await forStaff()).toMatchObject({ state: "approved", statement: "approved" });
    expect((await findCauses(db(), now())).filter((c) => c.key === `doc_expiring:${driver.id}:bank_statement`)).toEqual([]);
    const row = await db().selectFrom("drivers").select(["driver_id", "country", "account_type"]).where("driver_id", "=", driver.id).executeTakeFirstOrThrow();
    expect((await activationBlockers(db(), row, now())).filter((b) => b.endsWith(":bank_statement"))).toEqual([]);
  });

  it("without a decision it is clear, not missing; marked clear again, an approval stays", async () => {
    expect((await markStatement(staff, before.document_id, "clear")).status).toBe(200);
    expect(await state()).toBe("approved");
    await put("bank_statement", stored());
    await db().deleteFrom("driver_bank_reviews").where("driver_id", "=", driver.id).execute();
    expect(await forStaff()).toMatchObject({ state: "in_review", statement: "clear" });
    expect(await state()).toBe("in_review");
  });
});

it("an end date soon: no warning; on a waiting renewal it is not shown", async () => {
  await put("bank_statement", { expires_at: new Date(now().getTime() + 5 * DAY) });
  await sweepDocumentExpiry(db(), now());
  expect(await notices()).toEqual([]);
  expect((await items(driver, "/driver/reminders")).filter((r) => r["documentType"] === "bank_statement")).toEqual([]);
  const { document_id } = await statement();
  await db().insertInto("document_renewals").values({ renewal_id: newId("drn", now().getTime()), document_id, status: "in_review", expires_at: new Date(now().getTime() + 5 * DAY), file_name: "new.png", media_type: "image/png", file_size: 10, uploaded_at: now(), created_at: now(), updated_at: now(), key_id: "k", iv: Buffer.alloc(12), tag: Buffer.alloc(16), ciphertext: Buffer.alloc(8) }).execute();
  const all = [...(await items(driver, "/driver/documents")), ...((await staff.get(`/admin/drivers/${driver.id}`)).body["documents"] as Json[])].filter((d) => d["type"] === "bank_statement");
  expect(all).toHaveLength(4);
  expect(all.filter((d) => d["expiresAt"] !== undefined)).toEqual([]);
  await db().deleteFrom("document_renewals").where("document_id", "=", document_id).execute();
});

it("every other document expires as before: marked, told, shown, and it keeps the driver offline", async () => {
  await put("driving_license", { expires_at: new Date(now().getTime() - 1000) });
  await put("taxi_driver_license", { expires_at: new Date(now().getTime() + 5 * DAY) });
  await sweepDocumentExpiry(db(), now());
  const rows = await db().selectFrom("documents").select(["type", "status"]).where("owner_id", "=", driver.id).where("type", "in", ["driving_license", "taxi_driver_license", "bank_statement"]).orderBy("type").execute();
  expect(rows).toEqual([{ type: "bank_statement", status: "approved" }, { type: "driving_license", status: "expired" }, { type: "taxi_driver_license", status: "approved" }]);
  expect((await notices()).sort()).toEqual(["document_expired", "document_expiring"]);
  const own = (await items(driver, "/driver/documents")).find((d) => d["type"] === "driving_license")!;
  expect([own["status"], typeof own["expiresAt"]]).toEqual(["expired", "string"]);
  expect((await items(driver, "/driver/reminders")).filter((r) => ["driving_license", "taxi_driver_license"].includes(r["documentType"] as string)).map((r) => [r["documentType"], r["kind"], r["level"]]).sort()).toEqual([
    ["driving_license", "document_expired", "blocks_online"],
    ["taxi_driver_license", "document_expiring", "due_soon"],
  ]);
  expect((await findCauses(db(), now())).filter((c) => c.key.startsWith(`doc_expiring:${driver.id}:`)).map((c) => c.key).sort()).toEqual([`doc_expiring:${driver.id}:driving_license`, `doc_expiring:${driver.id}:taxi_driver_license`]);
  expect(await goOnline()).toEqual([409, "documents_expired", ["driver:driving_license"]]);
});
