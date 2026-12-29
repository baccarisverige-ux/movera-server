import { randomBytes } from "node:crypto";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Trx } from "../../src/db/db.js";
import { activationBlockers } from "../../src/drivers/readiness.js";
import { defaultSettings } from "../../src/drivers/onboardingSettings.js";
import { newId } from "../../src/ids.js";
import { transferRun } from "../../src/payments/connect.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Driver, type Json } from "../e2e/harness.js";
import { cardFake } from "../payments/cardFake.js";
import { bankApproved, bankNotApproved, decide, markStatement, openWindow, png, sendStatement } from "./bankReviewHelp.js";

/**
 * contract.json#driverBankDetails (0.18.332), the owner, 26 December 2026: a driver of a company types no bank; one who
 * leaves it, is taken out of it or starts a company of their own can add a bank again and is paid their own weeks. What was
 * earned in the company stays the company's. All numbers are made up, Stripe is a fake.
 */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const fake = cardFake();
let sim: Sim;
let boss: Driver;
let driver: Driver;
let staff: Admin;
let owner: Admin;
let fleetId: string;
let n = 0;
const db = () => sim.database.db;
const ago = (ms: number) => new Date(sim.clock.now.getTime() - ms);
const se = (accountNumber = "7312648", holderName = "Anna Svensson"): Json => ({ holderName, kind: "se", se: { clearingNumber: "5491", accountNumber } });
const answer = (res: { status: number; body: Json }) => [res.status, res.body["reason"]];

const put = async (body: Json = se()) => answer(await driver.put("/driver/bank-details", body));
const state = async () => (await driver.get("/driver/bank-details")).body["state"];
const profile = async (who = driver) => (await who.get("/driver/profile")).body;
const rows = async (who = driver) => {
  const me = await profile(who);
  return { own: (me["requiredDocuments"] as string[]).includes("bank_statement"), company: ((me["requiredFleetDocuments"] as string[] | undefined) ?? []).includes("bank_statement") };
};
const status = async (id: string) => (await db().selectFrom("payouts").select("status").where("payout_id", "=", id).executeTakeFirstOrThrow()).status;
const pay = async (id: string, body: Json = {}) => answer(await owner.post(`/admin/payouts/${id}/paid`, { confirmBankHold: true, ...body }));
const inCompany = (joined = ago(10 * DAY)) => db().updateTable("drivers").set({ fleet_id: fleetId, fleet_linked_at: joined }).where("driver_id", "=", driver.id).execute();
const account = () => db().insertInto("driver_payout_accounts").values({ driver_id: driver.id, account_id: `acct_way_${driver.id}`, status: "active", created_at: sim.clock.now, updated_at: sim.clock.now }).execute();

/** A week that waits, with the money earned in its middle. */
async function week(from: number, to: number, amountMinor = 5000): Promise<string> {
  const payoutId = newId("pyt", sim.clock.now.getTime() + ++n);
  await db().insertInto("payouts").values({ payout_id: payoutId, driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: amountMinor, lines: "[]", trip_count: 1, source: "manual", status: "pending", period_start: ago(from), period_end: ago(to), created_at: sim.clock.now }).execute();
  await db().insertInto("earnings_entries").values({ entry_id: newId("ern", sim.clock.now.getTime() + ++n), driver_id: driver.id, trip_id: null, kind: "bonus", currency: "SEK", amount_minor: amountMinor, gross_minor: null, commission_minor: null, cash_minor: null, payout_id: payoutId, at: ago((from + to) / 2) }).execute();
  return payoutId;
}
/** The driver's own week from before the company, and a week earned in it (joined ten days ago). */
const bothWeeks = async () => ({ own: await week(20 * DAY, 13 * DAY), company: await week(8 * DAY, 1 * DAY, 7000) });
async function mode(value: "typed" | "stripe") {
  await db().deleteFrom("config_live").where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").execute();
  await db().insertInto("config_live").values({ doc: "driver_app_config", zone_id: "Z001", version: 800 + ++n, document: JSON.stringify({ zoneId: "Z001", bankPayouts: { on: true }, bankDetails: { mode: value } }), published_at: sim.clock.now, published_by: null }).execute();
}
const leave = async () => expect((await driver.post("/driver/fleet/leave", {})).status).toBe(200);
const startCompany = async () => {
  const res = await driver.post("/driver/fleet/start-company", { expectedVersion: (await profile())["version"], company: { name: "Own Car AB", orgNumber: "556036-0793", address: "Vasagatan 1, Stockholm" } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};
/** Types the bank, sends the statement, staff mark it clear and approve the two together. */
async function wholeWay(own: string) {
  expect(await put()).toEqual([200, undefined]);
  expect([await state(), await pay(own)]).toEqual(["statement_missing", [409, "bank_not_approved"]]);
  const sent = await sendStatement(sim, driver, 7);
  expect([await state(), await pay(own)]).toEqual(["in_review", [409, "bank_not_approved"]]);
  expect((await markStatement(staff, String(sent["documentId"]), "clear")).status).toBe(200);
  expect([await state(), await pay(own)]).toEqual(["in_review", [409, "bank_not_approved"]]);
  const list = (await staff.get("/admin/bank-reviews?filter=waiting&limit=100")).body["items"] as Json[];
  expect(list.map((i) => i["driverId"])).toContain(driver.id);
  expect((await decide(staff, driver.id, "approved")).status).toBe(200);
  expect([await state(), await pay(own)]).toEqual(["approved", [200, undefined]]);
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api, env: { BANK_DETAILS_KEYS: randomBytes(32).toString("base64"), BANK_DETAILS_HASH_KEY: randomBytes(32).toString("base64") } });
  boss = await sim.driver(0, null);
  driver = await sim.driver(1, null);
  owner = await sim.owner();
  staff = await sim.admin("compliance");
  fleetId = (await db().selectFrom("fleets").select("fleet_id").where("owner_driver_id", "=", boss.id).executeTakeFirstOrThrow()).fleet_id;
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  await sim.advance(60);
  fake.reset();
  setCardStripe(fake.api);
  // The leavings are read from the audit, which is append only: the ones of earlier tests are forgotten.
  await db().transaction().execute(async (trx) => {
    await sql`SET LOCAL session_replication_role = replica`.execute(trx);
    await trx.deleteFrom("admin_audit").where("action", "=", "payout.hold").where("target_id", "=", driver.id).execute();
  });
  for (const t of ["driver_bank_reviews", "driver_bank_details", "driver_bank_details_history", "bank_change_notices", "driver_bank_holds", "driver_payout_accounts", "driver_contact_changes", "card_alerts", "card_transfer_items", "fleet_invitations"] as const) await db().deleteFrom(t).execute();
  await db().deleteFrom("documents").where("type", "=", "bank_statement").where("owner_id", "in", [boss.id, driver.id]).execute();
  await db().updateTable("payouts").set({ status: "paid", paid_at: sim.clock.now, paid_by: "test" }).where("status", "<>", "paid").execute();
  await db().updateTable("drivers").set({ account_type: "driver", account_status: "active", first_name: "Anna", last_name: "Svensson", zone_ids: ["Z001"], country: "SE", payout_hold_at: null, payout_hold_reason: null, payout_hold_by: null, online_status: "offline" }).where("driver_id", "=", driver.id).execute();
  await inCompany();
  await db().deleteFrom("fleets").where("owner_driver_id", "=", driver.id).execute();
  driver.session = await sim.signIn(driver.login, "driver");
  await mode("typed");
});

it("in the company: no bank is typed, the row is in no list, and no week goes to the driver", async () => {
  const { company } = await bothWeeks();
  expect(await put()).toEqual([409, "company_driver_no_bank"]);
  expect(await rows()).toEqual({ own: false, company: false });
  await bankApproved(db(), driver.id, sim.clock.now);
  expect(await pay(company)).toEqual([409, "payout_goes_to_company"]);
});

describe("the whole way back", () => {
  it.each([
    ["leaves", leave],
    ["is taken out by the company", async () => expect((await boss.post(`/driver/fleet/drivers/${driver.id}/remove`, {})).status).toBe(204)],
    ["is taken out by staff", async () => expect((await owner.post(`/admin/fleets/${fleetId}/drivers/${driver.id}/remove`, {})).status).toBe(204)],
  ])("the driver %s: sees the row, adds the bank, and the own week is paid; the company's is not", async (_how, out) => {
    const { own, company } = await bothWeeks();
    await out();
    expect(await rows()).toEqual({ own: true, company: false });
    await wholeWay(own);
    // Its bank is the company owner's: this driver's approved bank opens nothing for it.
    expect(await pay(company)).toEqual([409, "bank_not_approved"]);
    await bankApproved(db(), boss.id, sim.clock.now);
    expect(await pay(company)).toEqual([400, "reason_required"]);
    expect(await status(company)).toBe("pending");
  });

  it("the driver starts a company of their own: the row is the company's, and the same way", async () => {
    const { own, company } = await bothWeeks();
    await startCompany();
    expect(await rows()).toEqual({ own: false, company: true });
    await wholeWay(own);
    expect(await pay(company)).toEqual([409, "bank_not_approved"]);
    expect(await status(company)).toBe("pending");
  });

  it("the card job: after the release only the driver's own week is sent, with the bank approved and not before", async () => {
    await mode("stripe");
    await account();
    // v0.18.343 (driverBankDetails.approvedBank.stripeZone): a typed bank not approved yet keeps the card job waiting.
    await bankNotApproved(db(), driver.id, sim.clock.now);
    const { own, company } = await bothWeeks();
    expect(await transferRun(db(), sim.clock.now)).toBe(0);
    await leave();
    expect((await owner.post(`/admin/drivers/${driver.id}/payout-hold`, { held: false, reason: "The rest is the driver's" })).status).toBe(200);
    expect(await transferRun(db(), sim.clock.now)).toBe(0);
    await bankApproved(db(), driver.id, sim.clock.now);
    expect(await transferRun(db(), sim.clock.now)).toBe(1);
    expect(await transferRun(db(), sim.clock.now)).toBe(0);
    expect([await status(own), await status(company)]).toEqual(["paid", "pending"]);
  });
});

describe("a bank from before the company comes back as it is", () => {
  async function approvedBefore() {
    await db().updateTable("drivers").set({ fleet_id: null, fleet_linked_at: null }).where("driver_id", "=", driver.id).execute();
    await put();
    await markStatement(staff, String((await sendStatement(sim, driver, 1))["documentId"]), "clear");
    expect((await decide(staff, driver.id, "approved")).status).toBe(200);
    await inCompany();
  }
  it("approved, nothing changed: still approved, and the own week is paid at once", async () => {
    await approvedBefore();
    const { own } = await bothWeeks();
    await leave();
    expect(await state()).toBe("approved");
    expect(await pay(own)).toEqual([200, undefined]);
  });
  it("a new statement sent meanwhile, or other details after: checked again", async () => {
    await approvedBefore();
    await sendStatement(sim, driver, 2);
    const { own } = await bothWeeks();
    await leave();
    expect([await state(), await pay(own)]).toEqual(["in_review", [409, "bank_not_approved"]]);
    const seen = await openWindow(staff, driver.id);
    await markStatement(staff, seen.statement!.documentId, "clear");
    expect((await decide(staff, driver.id, "approved")).status).toBe(200);
    expect(await put(se("7312656"))).toEqual([200, undefined]);
    expect([await state(), await pay(own)]).toEqual(["in_review", [409, "bank_not_approved"]]);
  });
  it("rejected before: still rejected", async () => {
    await approvedBefore();
    await db().updateTable("driver_bank_reviews").set({ decision: "rejected" }).where("driver_id", "=", driver.id).execute();
    const { own } = await bothWeeks();
    await leave();
    expect([await state(), await pay(own)]).toEqual(["refused", [409, "bank_not_approved"]]);
  });
});

describe("what waits for the driver: the number, and whose each week is", () => {
  const COMPANY = async () => ({ kind: "company", fleetId, name: (await db().selectFrom("fleets").select("name").where("fleet_id", "=", fleetId).executeTakeFirstOrThrow()).name });
  const SELF = { kind: "driver", name: "Anna Svensson" };
  const number = async (who = driver) => ((await who.get("/driver/bank-details")).body["waitingPayouts"] as Json[]).map((m) => [m["amountMinor"], m["currency"]]);
  const listed = async (who = driver) => (await who.get("/driver/payouts?limit=200")).body["items"] as Json[];
  const payees = async (who = driver) => Object.fromEntries((await listed(who)).filter((p) => p["status"] === "pending").map((p) => [p["payoutId"], p["payee"]]));
  const weeks = async () => ({ own: await week(20 * DAY, 13 * DAY, 20000), company: await week(8 * DAY, 1 * DAY, 30000) });

  it.each([
    ["left a company", leave],
    ["has a company of their own", startCompany],
  ])("a driver who %s: only their own weeks are in the number, and the old company's say so", async (_how, out) => {
    const { own, company } = await weeks();
    await out();
    expect(await number()).toEqual([[20000, "SEK"]]);
    expect(await payees()).toEqual({ [own]: SELF, [company]: await COMPANY() });
    const byWeek = (await driver.get(`/driver/payouts/week?periodStart=${encodeURIComponent(ago(8 * DAY).toISOString())}`)).body;
    expect([byWeek["payoutId"], byWeek["payee"]]).toEqual([company, await COMPANY()]);
  });
  it("in the company: the number is the whole list, as today, and each week says whose it is", async () => {
    const { own, company } = await weeks();
    expect(await number()).toEqual([[50000, "SEK"]]);
    expect(await payees()).toEqual({ [own]: SELF, [company]: await COMPANY() });
  });
  it("a week below 0 is the driver's own debt, also one from the company: taken off, and it says driver", async () => {
    const { own, company } = await weeks();
    const debt = await week(8 * DAY - HOUR, 1 * DAY, -5000);
    await leave();
    expect(await number()).toEqual([[15000, "SEK"]]);
    expect(await payees()).toEqual({ [own]: SELF, [company]: await COMPANY(), [debt]: SELF });
  });
  it("the company's owner: their own weeks, never the members' (those are in the member's list)", async () => {
    await weeks();
    expect(await number(boss)).toEqual([[0, "SEK"]]);
    expect(await listed(boss).then((l) => l.filter((p) => p["status"] === "pending"))).toEqual([]);
  });
  it("a paid week says nothing new, and staff's answer is as before", async () => {
    const { own } = await weeks();
    await db().updateTable("payouts").set({ status: "paid", paid_at: sim.clock.now, paid_by: "test" }).where("payout_id", "=", own).execute();
    expect((await listed()).find((p) => p["payoutId"] === own)).not.toHaveProperty("payee");
    const staffs = (await owner.get("/admin/payouts?limit=200")).body["items"] as Json[];
    expect(staffs.filter((p) => "payee" in p)).toEqual([]);
  });
});

describe("the row bank_statement of a driver without a company", () => {
  it("is last, once, only in the driver's own answer; no other paper changes", async () => {
    const before = (await profile())["requiredDocuments"] as string[];
    await leave();
    expect((await profile())["requiredDocuments"]).toEqual([...before, "bank_statement"]);
    expect((await staff.get(`/admin/drivers/${driver.id}`)).body["requiredDocuments"]).toEqual(before);
  });
  it("the upload is accepted as the driver's own paper, staff find it on the driver's page and open the file", async () => {
    await leave();
    const sent = await sendStatement(sim, driver, 5);
    expect(sent).toMatchObject({ type: "bank_statement", ownerId: driver.id, status: "in_review" });
    const stored = await db().selectFrom("documents").select(["document_id", "owner_kind", "owner_id", "driver_id"]).where("owner_id", "=", driver.id).where("type", "=", "bank_statement").execute();
    expect(stored).toEqual([{ document_id: sent["documentId"], owner_kind: "driver", owner_id: driver.id, driver_id: driver.id }]);
    const listed = ((await staff.get(`/admin/drivers/${driver.id}`)).body["documents"] as Json[]).filter((d) => d["type"] === "bank_statement");
    expect(listed).toEqual([expect.objectContaining({ documentId: sent["documentId"], status: "in_review", hasFile: true })]);
    const file = await sim.app.inject({ method: "GET", url: `/api/v1/admin/documents/${String(sent["documentId"])}/file`, headers: { authorization: `Bearer ${staff.session.accessToken}` } });
    expect([file.statusCode, file.headers["content-type"]]).toEqual([200, "image/png"]);
    expect(file.rawPayload.equals(png(5))).toBe(true);
  });
  it("joins a company again: the row goes, the file, the details and the decision stay as they are", async () => {
    await leave();
    await put();
    await markStatement(staff, String((await sendStatement(sim, driver, 6))["documentId"]), "clear");
    expect((await decide(staff, driver.id, "approved")).status).toBe(200);
    const kept = async () => ({
      paper: await db().selectFrom("documents").selectAll().where("owner_id", "=", driver.id).where("type", "=", "bank_statement").execute(),
      files: await db().selectFrom("document_files").selectAll().where("document_id", "in", (q) => q.selectFrom("documents").select("document_id").where("owner_id", "=", driver.id).where("type", "=", "bank_statement")).execute(),
      bank: await db().selectFrom("driver_bank_details").selectAll().where("driver_id", "=", driver.id).execute(),
      decisions: await db().selectFrom("driver_bank_reviews").selectAll().where("driver_id", "=", driver.id).execute(),
    });
    const before = await kept();
    expect([before.paper.length, before.files.length, before.bank.length, before.decisions.length]).toEqual([1, 1, 1, 1]);
    const invited = await boss.post("/driver/fleet/invite", { phone: driver.login });
    expect((await driver.post(`/driver/fleet/invitations/${String(invited.body["invitationId"])}/accept`, {})).status).toBe(200);
    expect(await rows()).toEqual({ own: false, company: false });
    expect(await kept()).toEqual(before);
  });
  it("is not needed for the activation, gives no reminder and keeps nobody offline", async () => {
    const reminders = async () => ((await driver.get("/driver/reminders")).body["items"] as Json[]).filter((r) => r["documentType"] === "bank_statement");
    await leave();
    const row = await db().selectFrom("drivers").select(["driver_id", "country", "account_type"]).where("driver_id", "=", driver.id).executeTakeFirstOrThrow();
    expect((await activationBlockers(db(), row, sim.clock.now)).filter((b) => b.endsWith("bank_statement"))).toEqual([]);
    expect(await reminders()).toEqual([]);
    const at = { ...PLACES.nearSergels, accuracy: 5, measuredAt: sim.clock.now.toISOString() };
    const online = await driver.post("/driver/availability", { expectedVersion: (await profile())["version"], onlineStatus: "online", location: at });
    // A driver without a company drives for nobody yet: that reason, never this paper.
    expect(online.body["reason"]).not.toBe("documents_expired");
    expect(JSON.stringify(online.body["details"] ?? [])).not.toContain("bank_statement");
  });
  it("only where a bank can be typed: not in a zone on stripe, not without a zone, not in Tunisia", async () => {
    await leave();
    expect((await rows()).own).toBe(true);
    await mode("stripe");
    expect((await rows()).own).toBe(false);
    await mode("typed");
    const set = (values: { zone_ids?: string[]; country?: string }) => db().updateTable("drivers").set(values).where("driver_id", "=", driver.id).execute();
    await set({ zone_ids: [] });
    expect((await rows()).own).toBe(false);
    await db().updateTable("zones").set({ country: "TN" }).where("zone_id", "=", "Z001").execute();
    await set({ zone_ids: ["Z001"], country: "TN" });
    expect([(await rows()).own, await put()]).toEqual([false, [409, "bank_country_not_supported"]]);
    await db().updateTable("zones").set({ country: "SE" }).where("zone_id", "=", "Z001").execute();
  });
  it("gone again in a company, and never twice when the country asks every driver for it", async () => {
    await leave();
    expect((await rows()).own).toBe(true);
    await inCompany();
    expect((await rows()).own).toBe(false);
    await db().updateTable("drivers").set({ fleet_id: null, fleet_linked_at: null }).where("driver_id", "=", driver.id).execute();
    const settings = defaultSettings("SE");
    settings.documents.driver = ["bank_statement", ...settings.documents.driver];
    settings.documents.fleet = settings.documents.fleet.filter((t) => t !== "bank_statement");
    await db().insertInto("config_live").values({ doc: "onboarding", zone_id: "standard-SE", version: 1, document: JSON.stringify(settings), published_at: sim.clock.now, published_by: null }).execute();
    expect((await profile())["requiredDocuments"]).toEqual(settings.documents.driver);
    await db().deleteFrom("config_live").where("doc", "=", "onboarding").where("zone_id", "=", "standard-SE").execute();
  });
});

describe("a payment and the change of company never cross", () => {
  /** Holds the driver's row in one transaction, starts `other`, sees that it waits, then lets go. */
  async function waitsFor<T>(first: (trx: Trx) => Promise<unknown>, other: () => Promise<T>): Promise<T> {
    let settled = false;
    let running!: Promise<T>;
    await db().transaction().execute(async (trx) => {
      await first(trx);
      running = other().finally(() => (settled = true));
      await new Promise((r) => setTimeout(r, 400));
      expect(settled, "it waits for the row").toBe(false);
    });
    return running;
  }
  const paying = (trx: Trx) => trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", driver.id).forKeyShare().execute();
  const changing = (values: { fleet_id: string | null; fleet_linked_at: Date | null }) => async (trx: Trx) => {
    await trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", driver.id).forUpdate().execute();
    await trx.updateTable("drivers").set(values).where("driver_id", "=", driver.id).execute();
  };

  it("leaving, being taken out and starting a company wait for a payment that runs", async () => {
    expect((await waitsFor(paying, () => driver.post("/driver/fleet/leave", {}))).status).toBe(200);
    await inCompany();
    expect((await waitsFor(paying, () => boss.post(`/driver/fleet/drivers/${driver.id}/remove`, {}))).status).toBe(204);
    await inCompany();
    await waitsFor(paying, startCompany);
  });

  it("joining waits for a payment that runs", async () => {
    await leave();
    const invited = await boss.post("/driver/fleet/invite", { phone: driver.login });
    expect(invited.status, JSON.stringify(invited.body)).toBe(201);
    const joined = await waitsFor(paying, () => driver.post(`/driver/fleet/invitations/${String(invited.body["invitationId"])}/accept`, {}));
    expect(joined.status, JSON.stringify(joined.body)).toBe(200);
    expect(await put()).toEqual([409, "company_driver_no_bank"]);
  });

  it("a payment that waited for a joining reads the driver as a member; one that waited for a leaving needs the driver's bank", async () => {
    const running = await week(2 * DAY, 0);
    await db().updateTable("drivers").set({ fleet_id: null, fleet_linked_at: null }).where("driver_id", "=", driver.id).execute();
    await bankApproved(db(), driver.id, sim.clock.now);
    expect(await waitsFor(changing({ fleet_id: fleetId, fleet_linked_at: ago(DAY) }), () => pay(running))).toEqual([409, "payout_goes_to_company"]);
    await db().deleteFrom("driver_bank_reviews").where("driver_id", "=", driver.id).execute();
    expect(await waitsFor(changing({ fleet_id: null, fleet_linked_at: null }), () => pay(running))).toEqual([409, "bank_not_approved"]);
    expect(await status(running)).toBe("pending");
  });

  it("a bank saved while the driver joins: refused, nothing is kept", async () => {
    await db().updateTable("drivers").set({ fleet_id: null, fleet_linked_at: null }).where("driver_id", "=", driver.id).execute();
    expect(await waitsFor(changing({ fleet_id: fleetId, fleet_linked_at: sim.clock.now }), () => put())).toEqual([409, "company_driver_no_bank"]);
    expect(await db().selectFrom("driver_bank_details").select("driver_id").where("driver_id", "=", driver.id).execute()).toEqual([]);
  });
});
