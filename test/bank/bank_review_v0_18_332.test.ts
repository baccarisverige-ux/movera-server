import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { bankKeysFrom, setBankKeys } from "../../src/drivers/bankDetailsStore.js";
import { settingsProblems, defaultSettings } from "../../src/drivers/onboardingSettings.js";
import { seedTestAccounts } from "../../src/drivers/seedTest.js";
import { newId } from "../../src/ids.js";
import { Sim, type Admin, type Driver, type Json } from "../e2e/harness.js";
import { decide, markStatement, markUnopened, openStatement, openWindow, seenIn, sendStatement } from "./bankReviewHelp.js";
import { eraseAccount, scheduleForErase } from "./erase.js";

/**
 * contract.json#driverBankDetails.review (0.18.332): the bank statement alone is marked clear, then the statement and the
 * typed details are approved or rejected together. The driver never sees "approved" before that, nor any reason. All numbers
 * are made up.
 */
let sim: Sim;
let boss: Driver;
let owner: Admin;
let staff: Admin;
let n = 0;
const db = () => sim.database.db;
const HOUR = 3_600_000;
const later = (ms: number) => (sim.clock.now = new Date(sim.clock.now.getTime() + ms));
const ACCOUNT = "7312648";
const se = (accountNumber = ACCOUNT, holderName = "Anna Svensson"): Json => ({ holderName, kind: "se", se: { clearingNumber: "5491", accountNumber } });
const answer = (res: { status: number; body: Json }) => [res.status, res.body["reason"]];
const NOTE = "The name on the paper is another one";

const save = async (body: Json = se()) => {
  const res = await boss.put("/driver/bank-details", body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};
const mine = async () => (await boss.get("/driver/bank-details")).body;
const state = async () => (await mine())["state"];
const paper = async () => ((await boss.get("/driver/documents")).body["items"] as Json[]).filter((d) => d["type"] === "bank_statement");
const reminder = async () => ((await boss.get("/driver/reminders")).body["items"] as Json[]).filter((r) => r["documentType"] === "bank_statement");
const notices = async () => db().selectFrom("notifications").select(["kind", "title", "body", "data", "deep_link"]).where("subject_id", "=", boss.id).where("kind", "in", ["document_approved", "document_rejected", "bank_approved", "bank_refused"]).execute();
const audits = async (action: string) => db().selectFrom("admin_audit").select(["action", "detail", "target_id", "admin_id"]).where("action", "=", action).orderBy("audit_id").execute();
/** Everything the driver can read about the bank and the statement, as one text. */
const driverSees = async () => JSON.stringify([await mine(), await paper(), await reminder(), (await boss.get("/notifications?limit=50")).body, (await boss.get("/driver/profile")).body]);
async function clearStatement(fill = 1) {
  const sent = await sendStatement(sim, boss, fill);
  const res = await markStatement(staff, String(sent["documentId"]), "clear");
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}
async function approvedBank() {
  await save();
  await clearStatement();
  expect((await decide(staff, boss.id, "approved")).status).toBe(200);
  expect(await state()).toBe("approved");
}

beforeAll(async () => {
  const env = { BANK_DETAILS_KEYS: randomBytes(32).toString("base64"), BANK_DETAILS_HASH_KEY: randomBytes(32).toString("base64") };
  sim = await Sim.start({ env });
  boss = await sim.driver(0, null);
  owner = await sim.owner();
  staff = await sim.admin("compliance");
});
afterAll(async () => sim.stop());
beforeEach(async () => {
  later(4 * 24 * HOUR);
  for (const t of ["driver_bank_reviews", "driver_bank_details", "driver_bank_details_history", "driver_contact_changes", "bank_change_notices", "driver_bank_holds", "driver_payout_accounts", "notifications"] as const) await db().deleteFrom(t).execute();
  await db().deleteFrom("documents").where("type", "=", "bank_statement").where("owner_id", "=", boss.id).execute();
  await db().updateTable("payouts").set({ status: "paid", paid_at: sim.clock.now, paid_by: "test" }).where("status", "<>", "paid").execute();
  await db().updateTable("drivers").set({ first_name: "Anna", last_name: "Svensson", zone_ids: ["Z001"] }).where("driver_id", "=", boss.id).execute();
  await db().deleteFrom("config_live").where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").execute();
  await db().insertInto("config_live").values({ doc: "driver_app_config", zone_id: "Z001", version: 100 + ++n, document: JSON.stringify({ zoneId: "Z001", bankDetails: { mode: "typed" } }), published_at: sim.clock.now, published_by: null }).execute();
  boss.session = await sim.signIn(boss.login, "driver");
  for (const a of [owner, staff]) {
    const res = await sim.request("POST", "/admin/auth/sign-in", undefined, { email: a.login, password: "a long e2e test password" }, { key: null });
    a.session = { accessToken: String(res.body["accessToken"]), refreshToken: String(res.body["refreshToken"]) };
  }
});

describe("the states", () => {
  it("none, statement missing, in review (also while clear), approved; the driver is told only at the end", async () => {
    expect(await state()).toBe("none");
    expect((await save())["state"]).toBe("statement_missing");
    const sent = await sendStatement(sim, boss);
    later(1000);
    expect(await state()).toBe("in_review");
    const cleared = await markStatement(staff, String(sent["documentId"]), "clear");
    expect([cleared.status, cleared.body["status"], cleared.body["bankReview"]]).toEqual([200, "approved", { state: "in_review", statement: "clear", last4: "2648" }]);
    // Stored as an approved document, so activation reads it as before; the driver still sees "in review".
    expect(await state()).toBe("in_review");
    expect((await paper()).map((d) => [d["status"], d["reviewedAt"]])).toEqual([["in_review", undefined]]);
    expect(await reminder()).toMatchObject([{ kind: "document_in_review", level: "waiting" }]);
    expect(((await boss.get("/driver/profile")).body["documents"] as Json[]).filter((d) => d["type"] === "bank_statement").map((d) => d["status"])).toEqual(["in_review"]);
    expect(await notices()).toEqual([]);

    const done = await decide(staff, boss.id, "approved");
    expect([done.status, done.body["type"], done.body["bankReview"]]).toEqual([200, "bank_statement", { state: "approved", statement: "approved", last4: "2648" }]);
    expect(await state()).toBe("approved");
    expect((await paper()).map((d) => d["status"])).toEqual(["approved"]);
    expect(await reminder()).toEqual([]);
    expect(await notices()).toMatchObject([{ kind: "bank_approved", title: "Min bank", body: "Godkänt", deep_link: "movera-driver://bank", data: { state: "approved" } }]);
    expect(await audits("bank_details.approve")).toMatchObject([{ target_id: boss.id, detail: { last4: "2648" } }]);
  });
  it("a statement sent before the details is no bank yet; an older admin page's 'approved' only makes it clear", async () => {
    const sent = await sendStatement(sim, boss);
    const res = await markStatement(staff, String(sent["documentId"]), "approved");
    expect(res.body["bankReview"]).toEqual({ state: "none", statement: "clear" });
    expect(await notices()).toEqual([]);
    expect((await save())["state"]).toBe("in_review");
  });
  it("Mark clear needs the file opened first (v0.18.297 approveAfterOpening): 409 not_opened, nothing is clear; after opening it is", async () => {
    await save();
    const sent = await sendStatement(sim, boss);
    const id = String(sent["documentId"]);
    expect(answer(await markUnopened(staff, id, "clear"))).toEqual([409, "not_opened"]);
    expect((await openWindow(staff, boss.id)).statement?.status).toBe("in_review");
    expect(await state()).toBe("in_review");
    await openStatement(staff, id);
    expect((await markUnopened(staff, id, "clear")).status).toBe(200);
    expect((await openWindow(staff, boss.id)).statement?.status).toBe("clear");
  });
  it("'clear' is only for the bank statement", async () => {
    const other = await db().selectFrom("documents").select("document_id").where("owner_id", "=", boss.id).where("type", "=", "driving_license").executeTakeFirstOrThrow();
    expect(answer(await markStatement(staff, other.document_id, "clear"))).toEqual([400, "clear_not_allowed"]);
  });
  it("the statement has no end date: a sent one is not stored, and the setting refuses one", async () => {
    const sent = await sendStatement(sim, boss, 1, { expiresAt: new Date(sim.clock.now.getTime() + 40 * 24 * HOUR).toISOString() });
    expect(sent["expiresAt"]).toBeUndefined();
    await openStatement(staff, String(sent["documentId"]));
    const res = await staff.post(`/admin/documents/${String(sent["documentId"])}/review`, { decision: "clear", expiresAt: new Date(sim.clock.now.getTime() + 40 * 24 * HOUR).toISOString() });
    expect([res.status, res.body["expiresAt"]]).toEqual([200, undefined]);
    const settings = defaultSettings("SE");
    expect(settingsProblems(settings)).toEqual([]);
    expect(settingsProblems({ ...settings, expiringTypes: [...settings.expiringTypes, "bank_statement"] })).toHaveLength(1);
    expect(settingsProblems({ ...settings, validMonths: { bank_statement: 6 } })).toHaveLength(1);
  });
});

describe("the window that shows both", () => {
  it("the full details and the newest file, not kept anywhere; each look is one audit row without a number", async () => {
    await save();
    const sent = await sendStatement(sim, boss);
    const before = (await audits("bank_details.view")).length;
    const res = await sim.app.inject({ method: "GET", url: `/api/v1/admin/drivers/${boss.id}/bank-details/review`, headers: { authorization: `Bearer ${staff.session.accessToken}` } });
    expect([res.statusCode, res.headers["cache-control"]]).toEqual([200, "no-store"]);
    expect(res.json()).toMatchObject({ state: "in_review", statement: { documentId: sent["documentId"], status: "in_review", version: 1 }, bank: { kind: "se", holderName: "Anna Svensson", se: { clearingNumber: "5491", accountNumber: ACCOUNT } } });
    const rows = (await audits("bank_details.view")).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ target_id: boss.id });
    for (const word of [ACCOUNT, "Svensson"]) expect(JSON.stringify(rows)).not.toContain(word);
  });
  it("nothing typed and nothing sent: both null", async () => {
    expect(await openWindow(staff, boss.id)).toEqual({ state: "none", statement: null, bank: null });
  });
  it("only with the right to approve documents, and only in the staff member's own zones", async () => {
    const [support, elsewhere] = [await sim.admin("support"), await sim.admin("compliance", ["Z002"])];
    expect((await support.get(`/admin/drivers/${boss.id}/bank-details/review`)).status).toBe(403);
    await db().updateTable("drivers").set({ zone_ids: ["Z001"] }).where("driver_id", "=", boss.id).execute();
    expect(answer(await elsewhere.get(`/admin/drivers/${boss.id}/bank-details/review`))).toEqual([403, "zone_out_of_scope"]);
    expect(answer(await elsewhere.post(`/admin/drivers/${boss.id}/bank/review`, { decision: "approved" }))).toEqual([403, "zone_out_of_scope"]);
  });
});

describe("the decision on both", () => {
  const review = (body: Json) => staff.post(`/admin/drivers/${boss.id}/bank/review`, body);
  const decided = async () => (await db().selectFrom("driver_bank_reviews").select("decision").where("driver_id", "=", boss.id).where("ended_at", "is", null).execute()).map((r) => r.decision);

  it("no statement, no details, not clear: refused, nothing is written", async () => {
    await save();
    expect(answer(await review({ decision: "approved", ...seenIn(await openWindow(staff, boss.id)) }))).toEqual([404, "bank_not_uploaded"]);
    await db().deleteFrom("driver_bank_details").execute();
    await sendStatement(sim, boss);
    expect(answer(await review({ decision: "approved", ...seenIn(await openWindow(staff, boss.id)) }))).toEqual([409, "bank_details_missing"]);
    await save(se("7312655"));
    const res = await decide(staff, boss.id, "approved");
    expect([...answer(res), res.body["details"]]).toEqual([409, "bank_statement_not_clear", ["state:in_review", "statement:in_review"]]);
    expect([await decided(), await notices()]).toEqual([[], []]);
  });
  it("only the bank and the file that were seen: a new number, a new file, or an older page that does not say", async () => {
    await save();
    await clearStatement();
    const seen = seenIn(await openWindow(staff, boss.id));
    expect(answer(await review({ decision: "approved" }))).toEqual([409, "bank_changed"]);
    expect(answer(await review({ decision: "approved", ...seen, documentVersion: 99 }))).toEqual([409, "bank_changed"]);
    later(1000);
    await save(se("7312655"));
    expect(answer(await review({ decision: "approved", ...seen }))).toEqual([409, "bank_changed"]);
    const again = seenIn(await openWindow(staff, boss.id));
    await sendStatement(sim, boss, 2);
    expect(answer(await review({ decision: "approved", ...again }))).toEqual([409, "bank_changed"]);
    expect(await decided()).toEqual([]);
  });
  it("decided once: also two at the same time", async () => {
    await save();
    await clearStatement();
    const seen = seenIn(await openWindow(staff, boss.id));
    const both = await Promise.all([review({ decision: "approved", ...seen }), review({ decision: "rejected", note: NOTE, ...seen })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409)!.body["reason"]).toBe("bank_already_decided");
    expect(await decided()).toHaveLength(1);
  });
  it("the notices of a rejected and an approved bank are under Money and important", async () => {
    await save();
    await clearStatement();
    const groups = async () => db().selectFrom("notifications").select(["kind", "notice_group", "important"]).where("subject_id", "=", boss.id).where("kind", "in", ["bank_approved", "bank_refused"]).orderBy("kind").execute();
    expect((await decide(staff, boss.id, "rejected", NOTE)).status).toBe(200);
    expect(await groups()).toEqual([{ kind: "bank_refused", notice_group: "money", important: true }]);
    await save(se("7312655"));
    expect((await decide(staff, boss.id, "approved")).status).toBe(200);
    expect(await groups()).toEqual([
      { kind: "bank_approved", notice_group: "money", important: true },
      { kind: "bank_refused", notice_group: "money", important: true },
    ]);
  });
  it("rejected: it needs a reason, staff see it, the driver never does; saved again unchanged it stays refused", async () => {
    await save();
    await clearStatement();
    expect(answer(await decide(staff, boss.id, "rejected"))).toEqual([400, "note_required"]);
    expect((await decide(staff, boss.id, "rejected", NOTE)).body["bankReview"]).toMatchObject({ state: "refused" });
    expect((await openWindow(staff, boss.id)).decision).toMatchObject({ decision: "rejected", note: NOTE });
    expect(await state()).toBe("refused");
    expect((await save())["state"]).toBe("refused");
    expect(await notices()).toMatchObject([{ kind: "bank_refused", title: "Min bank", body: "Avslaget", data: { state: "refused" } }]);
    expect(await driverSees()).not.toContain(NOTE);
    // New numbers: checked again, and the unchanged statement is still clear.
    later(1000);
    expect((await save(se("7312655")))["state"]).toBe("in_review");
    expect((await openWindow(staff, boss.id)).statement?.status).toBe("clear");
  });
});

it.each([["fr", "Ma banque", "Approuvé", "Refusé"], ["en", "My bank", "Approved", "Rejected"], ["sv", "Min bank", "Godkänt", "Avslaget"]] as const)("the notice in %s: the page's name and the state word, nothing else", async (language, title, approved, refused) => {
  await db().updateTable("drivers").set({ language }).where("driver_id", "=", boss.id).execute();
  try {
    await approvedBank();
    later(1000);
    await save(se("7312655"));
    expect((await decide(staff, boss.id, "rejected", NOTE)).status).toBe(200);
    expect((await notices()).map((x) => [x.title, x.body])).toEqual([[title, approved], [title, refused]]);
  } finally {
    await db().updateTable("drivers").set({ language: null }).where("driver_id", "=", boss.id).execute();
  }
});

it("the notice follows the language the app shows (contract.json#noticeLanguage.appLanguage), not the account's", async () => {
  await db().updateTable("drivers").set({ language: "sv", app_language: "fr" }).where("driver_id", "=", boss.id).execute();
  try {
    await approvedBank();
    expect((await notices()).map((x) => [x.title, x.body])).toEqual([["Ma banque", "Approuvé"]]);
  } finally {
    await db().updateTable("drivers").set({ language: null, app_language: null }).where("driver_id", "=", boss.id).execute();
  }
});

it("another file is never behind the same documentId and version: sent again, after a rejection, a renewal, its replacement, a renewal made clear", async () => {
  await save();
  const files = new Map<string, number>();
  let fill = 0;
  /** The file staff would open now, by what they send back. */
  const look = async () => {
    const { statement } = await openWindow(staff, boss.id);
    const res = await sim.app.inject({ method: "GET", url: `/api/v1/admin/documents/${statement!.documentId}/file`, headers: { authorization: `Bearer ${staff.session.accessToken}` } });
    expect(res.statusCode).toBe(200);
    const seen = `${statement!.documentId}:${statement!.version}`;
    const file = res.rawPayload.at(-1)!;
    expect(file).toBe(fill);
    expect(files.get(seen) ?? file, `${seen} was another file`).toBe(file);
    files.set(seen, file);
    return statement!.documentId;
  };
  const send = async () => {
    later(1000);
    await sendStatement(sim, boss, ++fill);
    return look();
  };
  const mark = async (id: string, decision: "clear" | "rejected") => {
    expect((await markStatement(staff, id, decision, decision === "rejected" ? NOTE : undefined)).status).toBe(200);
    return look();
  };
  const first = await send();
  expect(await send()).toBe(first);
  await mark(first, "rejected");
  expect(await send()).toBe(first);
  await mark(first, "clear");
  const renewal = await send();
  expect(renewal).not.toBe(first);
  expect(await send()).toBe(renewal);
  await mark(renewal, "rejected");
  expect(await send()).toBe(renewal);
  expect(await mark(renewal, "clear")).toBe(first);
  await mark(first, "rejected");
  await send();
  expect(new Set(files.values()).size).toBe(fill);
});

describe("the statement alone is rejected", () => {
  it("refused; the reason is for staff: not in the notice, its data, the document or the reminder, and no stop from going online", async () => {
    await save();
    const sent = await sendStatement(sim, boss);
    const res = await markStatement(staff, String(sent["documentId"]), "rejected", NOTE);
    expect([res.body["reviewNote"], res.body["bankReview"]]).toEqual([NOTE, { state: "refused", statement: "rejected", last4: "2648" }]);
    expect(await state()).toBe("refused");
    expect((await notices()).map((x) => x.kind)).toEqual(["document_rejected"]);
    expect(await reminder()).toMatchObject([{ kind: "document_rejected", level: "due_soon" }]);
    expect((await paper()).map((d) => d["status"])).toEqual(["rejected"]);
    expect(await driverSees()).not.toContain(NOTE);
    later(1000);
    await sendStatement(sim, boss, 2);
    expect(await state()).toBe("in_review");
  });
  it("a newer file that is rejected counts, not the older approved one; no reason either", async () => {
    await approvedBank();
    later(1000);
    const sent = await sendStatement(sim, boss, 2);
    expect(sent["renewalOf"]).toBeDefined();
    await markStatement(staff, String(sent["documentId"]), "rejected", NOTE);
    expect(await state()).toBe("refused");
    expect((await paper()).map((d) => d["status"])).toEqual(["rejected", "rejected"]);
    expect(await reminder()).toMatchObject([{ level: "due_soon" }]);
    expect(await driverSees()).not.toContain(NOTE);
  });
  it("a missing statement is a reminder that does not stop anyone either", async () => {
    expect(await reminder()).toMatchObject([{ kind: "document_needed", level: "due_soon" }]);
  });
});

describe("an approval ends at once", () => {
  it.each([
    ["other numbers", async (): Promise<void> => void (await save(se("7312655"))), "clear"],
    ["another holder name", async (): Promise<void> => {
      await db().updateTable("drivers").set({ first_name: "Anna Maria" }).where("driver_id", "=", boss.id).execute();
      await save(se(ACCOUNT, "Anna Maria Svensson"));
    }, "clear"],
    ["a new statement", async (): Promise<void> => void (await sendStatement(sim, boss, 2)), "in_review"],
  ] as const)("%s: checked again", async (_what, change, statement) => {
    await approvedBank();
    later(1000);
    await change();
    expect(await state()).toBe("in_review");
    expect((await openWindow(staff, boss.id)).statement?.status).toBe(statement);
    expect((await paper())[0]!["status"]).toBe("in_review");
  });
  it("a holder name alone is in the audit, without the name; the same bank again changes nothing", async () => {
    await approvedBank();
    const before = (await audits("bank_details.saved")).length;
    expect((await save())["state"]).toBe("approved");
    expect(await audits("bank_details.saved")).toHaveLength(before);
    await db().updateTable("drivers").set({ first_name: "Anna Maria" }).where("driver_id", "=", boss.id).execute();
    await save(se(ACCOUNT, "Anna Maria Svensson"));
    const rows = (await audits("bank_details.saved")).slice(before);
    expect(rows).toMatchObject([{ detail: { holderChanged: true, last4: "2648" } }]);
    expect(JSON.stringify(rows)).not.toContain("Svensson");
  });
  it("a statement rejected later and marked clear again does not bring the old approval back", async () => {
    await approvedBank();
    const id = (await openWindow(staff, boss.id)).statement!.documentId;
    await markStatement(staff, id, "rejected", NOTE);
    expect(await state()).toBe("refused");
    await markStatement(staff, id, "clear");
    expect(await state()).toBe("in_review");
  });
});

describe("where staff and the driver read it", () => {
  const payout = async (amountMinor: number, status: "pending" | "pending_approval" | "paid" = "pending", currency = "SEK"): Promise<string> => {
    const payoutId = newId("pyt", sim.clock.now.getTime() + ++n);
    const start = new Date(Date.UTC(2026, 0, 5, 0, 0, n));
    await db().insertInto("payouts").values({ payout_id: payoutId, driver_id: boss.id, zone_id: "Z001", currency, amount_minor: amountMinor, lines: JSON.stringify([]), trip_count: 1, source: "manual", status, period_start: start, period_end: new Date(start.getTime() + HOUR), created_at: sim.clock.now }).execute();
    return payoutId;
  };
  it("staff: on the driver, on the payout, in the masked bank; the driver's own views never have it", async () => {
    await save();
    const id = await payout(5000);
    const review = { state: "statement_missing", statement: "none", last4: "2648" };
    expect((await staff.get(`/admin/drivers/${boss.id}`)).body["bankReview"]).toEqual(review);
    const list = (await owner.get("/admin/drivers?limit=200")).body["items"] as Json[];
    expect(list.find((d) => d["driverId"] === boss.id)!["bankReview"]).toEqual(review);
    const payouts = (await owner.get("/admin/payouts?limit=200")).body["items"] as Json[];
    expect(payouts.find((p) => p["payoutId"] === id)!["bankReview"]).toEqual(review);
    expect((await owner.get(`/admin/drivers/${boss.id}/bank-details`)).body["state"]).toBe("statement_missing");
    for (const path of ["/driver/profile", "/driver/payouts", "/driver/documents"]) expect(JSON.stringify((await boss.get(path)).body), path).not.toContain("bankReview");
  });
  it("the waiting sum is exactly the waiting weeks of the driver's list, less the weeks below 0, by currency", async () => {
    expect((await mine())["waitingPayouts"]).toEqual([{ amountMinor: 0, currency: "SEK" }]);
    await payout(50000);
    await payout(30000, "pending_approval");
    await payout(99900, "paid");
    const owes = await payout(-20000);
    await payout(1500, "pending", "EUR");
    const listed = async (): Promise<number> => {
      const items = (await boss.get("/driver/payouts?limit=200")).body["items"] as Array<{ status: string; amount: { amountMinor: number; currency: string } }>;
      return items.filter((p) => p.status === "pending" && p.amount.currency === "SEK").reduce((sum, p) => sum + p.amount.amountMinor, 0);
    };
    expect(await listed()).toBe(60000);
    expect((await mine())["waitingPayouts"]).toEqual([{ amountMinor: 60000, currency: "SEK" }, { amountMinor: 1500, currency: "EUR" }]);
    // Part of what was owed is paid since: that week takes less.
    await db().insertInto("earnings_entries").values({ entry_id: newId("ern", sim.clock.now.getTime() + ++n), driver_id: boss.id, kind: "paid_to_movera", currency: "SEK", amount_minor: 5000, at: sim.clock.now, payout_id: owes } as never).execute();
    later(1000);
    expect(((await mine())["waitingPayouts"] as Json[])[0]).toEqual({ amountMinor: 65000, currency: "SEK" });
    await payout(-900000);
    expect(((await mine())["waitingPayouts"] as Json[])[0]).toEqual({ amountMinor: 0, currency: "SEK" });
  });
  it("no payout day before the bank is approved, and none while the pause runs", async () => {
    const day = async (): Promise<unknown> => (await boss.get("/driver/payouts")).body["nextPayoutAt"];
    await approvedBank();
    // This zone is typed: staff pay by hand and the weekly day is shown, also to a driver with an old payout account.
    await db().insertInto("driver_payout_accounts").values({ driver_id: boss.id, account_id: `acct_${boss.id}`, status: "active", created_at: sim.clock.now, updated_at: sim.clock.now }).execute();
    const account = async (): Promise<unknown> => (await boss.get("/driver/payout-account")).body["nextPayoutAt"];
    expect(await day()).toEqual(expect.any(String));
    expect(await account()).toBe(await day());
    const id = await payout(5000);
    const due = async (): Promise<unknown> => ((await boss.get("/driver/payouts")).body["items"] as Json[]).find((p) => p["payoutId"] === id)!["payoutDueLocal"];
    expect(await due()).toEqual(expect.any(String));
    later(1000);
    await save(se("7312655"));
    expect(await day()).toBeUndefined();
    expect([await due(), await account()]).toEqual([undefined, null]);
    expect((await decide(staff, boss.id, "approved")).status).toBe(200);
    expect([await state(), await day()]).toEqual(["approved", undefined]);
    expect([await due(), await account()]).toEqual([undefined, null]);
    later(73 * HOUR);
    expect([await day(), await due()]).toEqual([expect.any(String), expect.any(String)]);
    expect(await account()).toBe(await day());
  });
});

it("the account's erase takes the decisions too", async () => {
  const phone = TEST_PHONES[2]!;
  const gone = await sim.driver(2, null);
  expect(gone.login).toBe(phone);
  await db().insertInto("driver_bank_reviews").values({ driver_id: gone.id, bank_id: "bnk_gone", document_id: "doc_gone", file_at: sim.clock.now, decision: "rejected", note: NOTE, decided_by: "test", decided_at: sim.clock.now }).execute();
  await scheduleForErase(db(), gone.id, sim.clock.now);
  await eraseAccount(db(), gone.id, sim.clock.now);
  expect(await db().selectFrom("driver_bank_reviews").select("review_id").where("driver_id", "=", gone.id).execute()).toEqual([]);
});

it("the test accounts' owner gets an approved bank, once, and a bank that is there is left", async () => {
  setBankKeys(bankKeysFrom({ BANK_DETAILS_KEYS: randomBytes(32).toString("base64"), BANK_DETAILS_HASH_KEY: randomBytes(32).toString("base64") }));
  const key = { keyId: "k-test", key: randomBytes(32) };
  await db().transaction().execute((trx) => seedTestAccounts(trx, undefined, sim.clock.now, key as never));
  expect(await state()).toBe("approved");
  const bank = async () => db().selectFrom("driver_bank_details").select("bank_id").where("driver_id", "=", boss.id).executeTakeFirstOrThrow();
  const first = await bank();
  await db().transaction().execute((trx) => seedTestAccounts(trx, undefined, sim.clock.now, key as never));
  expect(await bank()).toEqual(first);
});
