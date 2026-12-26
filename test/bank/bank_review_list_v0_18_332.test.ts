import { randomBytes } from "node:crypto";
import type { KyselyPlugin } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listBankReviews } from "../../src/drivers/bankReview.js";
import { newId } from "../../src/ids.js";
import { Sim, type Admin, type Driver, type Json } from "../e2e/harness.js";
import { bankApproved, decide, markStatement, sendStatement } from "./bankReviewHelp.js";

/**
 * contract.json#driverBankDetails.review.list (0.18.332): the banks staff have to check. Whoever is paid himself is in it (a
 * company's owner, or a driver outside every company); a company's member is not. The counts are of the same rows.
 */
let sim: Sim;
let companyOwner: Driver;
let alone: Driver;
let staff: Admin;
let n = 0;
const db = () => sim.database.db;
const minute = () => (sim.clock.now = new Date(sim.clock.now.getTime() + 60_000));
type Page = { items: Json[]; counts: Record<string, number>; nextCursor: string | null };
const list = async (filter: string, who: Admin = staff, more = "") => {
  const res = await who.get(`/admin/bank-reviews?filter=${filter}${more}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as unknown as Page;
};
const ids = async (filter: string, who: Admin = staff, more = "") => (await list(filter, who, more)).items.map((i) => i["driverId"]);
const se = (accountNumber: string, holderName: string): Json => ({ holderName, kind: "se", se: { clearingNumber: "5491", accountNumber } });
async function named(driver: Driver, first: string, last: string, accountNumber: string) {
  await db().updateTable("drivers").set({ first_name: first, last_name: last, zone_ids: ["Z001"] }).where("driver_id", "=", driver.id).execute();
  const res = await driver.put("/driver/bank-details", se(accountNumber, `${first} ${last}`));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

beforeAll(async () => {
  sim = await Sim.start({ env: { BANK_DETAILS_KEYS: randomBytes(32).toString("base64"), BANK_DETAILS_HASH_KEY: randomBytes(32).toString("base64") } });
  companyOwner = await sim.driver(0, null);
  alone = await sim.driver(1, null);
  staff = await sim.admin("compliance");
  await db().deleteFrom("driver_bank_reviews").execute();
  await db().deleteFrom("driver_bank_details").execute();
  await db().deleteFrom("driver_bank_details_history").execute();
  await db().deleteFrom("documents").where("type", "=", "bank_statement").execute();
  await db().insertInto("config_live").values({ doc: "driver_app_config", zone_id: "Z001", version: 100, document: JSON.stringify({ zoneId: "Z001", bankDetails: { mode: "typed" } }), published_at: sim.clock.now, published_by: null }).onConflict((c) => c.columns(["doc", "zone_id"]).doUpdateSet({ document: JSON.stringify({ zoneId: "Z001", bankDetails: { mode: "typed" } }) })).execute();
});
afterAll(async () => sim.stop());

describe("the list of banks to check", () => {
  it("a company's owner is in it from the start; a member never, also with a typed bank and a waiting payout", async () => {
    const page = await list("all");
    expect(page.items.map((i) => i["driverId"])).toEqual([companyOwner.id]);
    expect(page.items[0]).toMatchObject({ state: "none", statement: "none" });
    expect(page.counts).toEqual({ waiting: 0, approved: 0, notApproved: 1, rejected: 0, all: 1 });
    await bankApproved(db(), alone.id, sim.clock.now);
    expect(await ids("all")).toEqual([companyOwner.id]);
    await db().deleteFrom("driver_bank_reviews").execute();
    await db().deleteFrom("driver_bank_details").execute();
    await db().deleteFrom("documents").where("type", "=", "bank_statement").execute();
  });
  it("a driver outside every company who sent only a statement: not approved and all, never waiting; a member never", async () => {
    const membership = await db().selectFrom("drivers").select(["fleet_id", "fleet_linked_at"]).where("driver_id", "=", alone.id).executeTakeFirstOrThrow();
    const sent = await sendStatement(sim, alone, 9);
    expect(await ids("all")).toEqual([companyOwner.id]);
    await db().updateTable("drivers").set({ fleet_id: null, fleet_linked_at: null }).where("driver_id", "=", alone.id).execute();
    for (const step of ["in_review", "clear", "rejected"]) {
      if (step !== "in_review") expect((await markStatement(staff, String(sent["documentId"]), step, step === "rejected" ? "Not readable" : undefined)).status).toBe(200);
      const page = await list("not_approved");
      expect(page.items.find((i) => i["driverId"] === alone.id), step).toMatchObject({ state: "none", statement: step });
      expect(page.counts, step).toEqual({ waiting: 0, approved: 0, notApproved: 2, rejected: 0, all: 2 });
      expect((await ids("all")).sort(), step).toEqual([alone.id, companyOwner.id].sort());
      expect(await ids("waiting"), step).toEqual([]);
    }
    await db().deleteFrom("documents").where("type", "=", "bank_statement").execute();
    await db().updateTable("drivers").set(membership).where("driver_id", "=", alone.id).execute();
  });
  it("a driver outside every company is in it once money waits for them", async () => {
    await db().updateTable("drivers").set({ fleet_id: null, fleet_linked_at: null }).where("driver_id", "=", alone.id).execute();
    expect(await ids("all")).toEqual([companyOwner.id]);
    const start = new Date(sim.clock.now.getTime() - 3_600_000);
    await db().insertInto("payouts").values({ payout_id: newId("pyt", sim.clock.now.getTime() + ++n), driver_id: alone.id, zone_id: "Z001", currency: "SEK", amount_minor: 5000, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "pending", period_start: start, period_end: sim.clock.now, created_at: sim.clock.now }).execute();
    expect((await ids("not_approved")).sort()).toEqual([alone.id, companyOwner.id].sort());
  });
  it("the filters, their counts and the order follow each step: sent, clear, approved, new numbers, rejected", async () => {
    await named(companyOwner, "Anna", "Svensson", "7312648");
    await sendStatement(sim, companyOwner, 1);
    minute();
    await named(alone, "Erik", "Lund", "7312655");
    const paper = await sendStatement(sim, alone, 2);
    expect(await ids("waiting")).toEqual([companyOwner.id, alone.id]);
    const page = await list("waiting");
    expect(page.counts).toEqual({ waiting: 2, approved: 0, notApproved: 2, rejected: 0, all: 2 });
    expect(page.items[1]).toMatchObject({ name: "Erik Lund", state: "in_review", statement: "in_review", last4: "2655", waitingSince: sim.clock.now.toISOString() });

    await markStatement(staff, String(paper["documentId"]), "clear");
    expect((await list("waiting")).items[1]).toMatchObject({ statement: "clear" });
    expect((await decide(staff, alone.id, "approved")).status).toBe(200);
    expect([await ids("waiting"), await ids("approved"), await ids("not_approved")]).toEqual([[companyOwner.id], [alone.id], [companyOwner.id]]);
    expect((await list("all")).counts).toEqual({ waiting: 1, approved: 1, notApproved: 1, rejected: 0, all: 2 });

    minute();
    await db().deleteFrom("bank_change_notices").execute();
    await db().deleteFrom("driver_bank_holds").execute();
    await named(alone, "Erik", "Lund", "7312648");
    expect(await ids("waiting")).toEqual([companyOwner.id, alone.id]);
    expect((await decide(staff, alone.id, "rejected", "Another name")).status).toBe(200);
    expect([await ids("rejected"), (await list("rejected")).counts]).toEqual([[alone.id], { waiting: 1, approved: 0, notApproved: 2, rejected: 1, all: 2 }]);
  });
  it("page by page, and a cursor that is not one is refused", async () => {
    const first = await list("all", staff, "&limit=1");
    expect(first.items.map((i) => i["driverId"])).toEqual([companyOwner.id]);
    const second = await list("all", staff, `&limit=1&cursor=${first.nextCursor}`);
    expect([second.items.map((i) => i["driverId"]), second.nextCursor]).toEqual([[alone.id], null]);
    const bad = await staff.get("/admin/bank-reviews?cursor=abc");
    expect([bad.status, bad.body["reason"]]).toEqual([400, "invalid_cursor"]);
  });
  it("only the staff member's own zones, only with the right to approve documents", async () => {
    const elsewhere = await sim.admin("compliance", ["Z002"]);
    expect(await list("all", elsewhere)).toEqual({ items: [], counts: { waiting: 0, approved: 0, notApproved: 0, rejected: 0, all: 0 }, nextCursor: null });
    expect((await elsewhere.get("/admin/bank-reviews?zoneId=Z001")).status).toBe(403);
    expect(await ids("all", staff, "&zoneId=Z001")).toHaveLength(2);
    const support = await sim.admin("support");
    expect((await support.get("/admin/bank-reviews")).status).toBe(403);
  });
  it("no full number, no audit row, and the same two reads however many rows", async () => {
    const audits = async () => Number((await db().selectFrom("admin_audit").select((e) => e.fn.countAll().as("n")).executeTakeFirstOrThrow()).n);
    const before = await audits();
    const text = JSON.stringify(await list("all"));
    for (const word of ["7312648", "7312655", "5491"]) expect(text).not.toContain(word);
    expect(await audits()).toBe(before);
    let reads = 0;
    const counter: KyselyPlugin = { transformQuery: (args) => (reads++, args.node), transformResult: async (args) => args.result };
    await listBankReviews(db().withPlugin(counter), null, { filter: "all", limit: 200 });
    expect(reads).toBe(2);
  });
});
