import { createHash, randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eraseAccount, scheduleForErase } from "./erase.js";
import { base32Decode, totpCode, totpStep } from "../../src/admin/totp.js";
import { buildApp } from "../../src/app.js";
import { TEST_CODE } from "../../src/auth/service.js";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { bankKeysFrom, reencryptBankDetails, setBankKeys, type BankKeys } from "../../src/drivers/bankDetailsStore.js";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { newId } from "../../src/ids.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { Sim, type Admin, type Driver, type Json } from "../e2e/harness.js";
import { cardFake } from "../payments/cardFake.js";

// Set-up: the bank of every driver here is approved.
vi.mock("../../src/drivers/bankApproved.js", () => import("../support/bankApproved.js"));

/**
 * contract.json#driverBankDetails (0.18.281): the driver types his bank in the app, only in a zone whose
 * DriverAppConfig.bankDetails.mode is typed (every zone starts on stripe). Stored encrypted, shown masked, revealed to a
 * Super admin with a fresh code. It moves no money. All numbers are made up; Stripe is a fake.
 */
const fake = cardFake();
let sim: Sim;
let boss: Driver;
let member: Driver;
let owner: Admin;
let finance: Admin;
let fleetId: string;
let ownerCode: () => string;
let env: { BANK_DETAILS_KEYS: string; BANK_DETAILS_HASH_KEY: string };
let keys: BankKeys;
let n = 0;
const MIN = 60_000;
const HOUR = 60 * MIN;
const SE = { clearing: "5491", account: "7312648" };
const IBAN = "SE4550000000058398257466";
const DIGITS = [SE.account, IBAN, "50000000058398257466"];
const db = () => sim.database.db;
const later = (ms: number) => (sim.clock.now = new Date(sim.clock.now.getTime() + ms));
const PATH = "/driver/bank-details";
const adminPath = (id: string) => `/admin/drivers/${id}/bank-details`;
const se = (over: Json = {}): Json => ({ holderName: "Anna Svensson", kind: "se", se: { clearingNumber: SE.clearing, accountNumber: SE.account }, ...over });
const iban = (over: Json = {}): Json => ({ holderName: "Anna Svensson", kind: "iban", iban: { iban: IBAN }, ...over });
const answer = (res: { status: number; body: Json }) => [res.status, res.body["reason"]];

async function mode(value: "stripe" | "typed" | undefined, bankPayoutsOn?: boolean, zoneId = "Z001") {
  const document = { zoneId, ...(value ? { bankDetails: { mode: value } } : {}), ...(bankPayoutsOn === undefined ? {} : { bankPayouts: { on: bankPayoutsOn } }) };
  await db().deleteFrom("config_live").where("doc", "=", "driver_app_config").where("zone_id", "=", zoneId).execute();
  await db().insertInto("config_live").values({ doc: "driver_app_config", zone_id: zoneId, version: 100 + ++n, document: JSON.stringify(document), published_at: sim.clock.now, published_by: null }).execute();
}
const rows = async () => ({ now: await db().selectFrom("driver_bank_details").selectAll().execute(), history: await db().selectFrom("driver_bank_details_history").selectAll().orderBy("history_id").execute() });
const audits = async (action: string) => db().selectFrom("admin_audit").selectAll().where("action", "=", action).orderBy("audit_id").execute();
const holds = async () => db().selectFrom("driver_bank_holds").selectAll().where("driver_id", "=", boss.id).orderBy("hold_id").execute();
const alerts = async () => db().selectFrom("card_alerts").selectAll().where("solved_at", "is", null).execute();
async function pendingPayout(amountMinor = 5000) {
  const payoutId = newId("pyt", sim.clock.now.getTime() + ++n);
  const start = new Date(Date.UTC(2026, 0, 5, 0, 0, n));
  await db().insertInto("payouts").values({ payout_id: payoutId, driver_id: boss.id, zone_id: "Z001", currency: "SEK", amount_minor: amountMinor, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "pending", period_start: start, period_end: new Date(start.getTime() + 7 * 24 * HOUR), created_at: sim.clock.now }).execute();
  return payoutId;
}
/** The whole database as text, without the two encrypted columns: no digit of an account may be in it. */
async function digitsAnywhere(): Promise<string[]> {
  const tables = (await sql<{ t: string }>`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`.execute(db())).rows;
  const found: string[] = [];
  for (const { t } of tables) {
    const text = (await sql<{ x: string | null }>`SELECT string_agg(x::text, ' ') AS x FROM ${sql.table(t)} x`.execute(db())).rows[0]!.x ?? "";
    for (const d of DIGITS) if (text.includes(d)) found.push(`${t}: ${d}`);
  }
  return found;
}
async function freshSignIn(driver: Driver) {
  driver.session = await sim.signIn(driver.login, "driver");
}
const reveal = (who: Admin, body: Json) => who.post(`${adminPath(boss.id)}/reveal`, body);

beforeAll(async () => {
  env = { BANK_DETAILS_KEYS: randomBytes(32).toString("base64"), BANK_DETAILS_HASH_KEY: randomBytes(32).toString("base64") };
  sim = await Sim.start({ stripe: fake.api, env });
  keys = bankKeysFrom(env)!;
  boss = await sim.driver(0, null);
  member = await sim.driver(1, null);
  owner = await sim.owner();
  finance = await sim.admin("finance");
  fleetId = (await db().selectFrom("fleets").select("fleet_id").where("owner_driver_id", "=", boss.id).executeTakeFirstOrThrow()).fleet_id;
  const start = await owner.post("/admin/auth/totp/enrol", { password: "a long e2e test password" });
  const secret = String(start.body["secret"]);
  const code = () => totpCode(base32Decode(secret), totpStep(sim.clock.now));
  expect((await owner.post("/admin/auth/totp/enrol/confirm", { code: code() })).status).toBe(200);
  ownerCode = () => {
    later(31_000);
    return code();
  };
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  // A new day: sign-ins, reveals and refusals of the test before are out of every rolling hour.
  later(4 * 24 * HOUR);
  fake.reset();
  setCardStripe(fake.api);
  setBankKeys(keys);
  for (const t of ["driver_bank_reviews", "driver_bank_details", "driver_bank_details_history", "driver_contact_changes", "bank_change_notices", "driver_bank_holds", "card_alerts", "outbound_notices", "driver_payout_accounts", "admin_sign_in_failures", "notifications"] as const) await db().deleteFrom(t as "driver_bank_details").execute();
  await db().updateTable("payouts").set({ status: "paid", paid_at: sim.clock.now, paid_by: "test" }).where("status", "in", ["pending", "pending_approval"]).execute();
  await db().updateTable("drivers").set({ first_name: "Anna Maria", last_name: "Svensson", zone_ids: ["Z001"], fleet_id: fleetId, phone: TEST_PHONES[0]!, payout_hold_at: null, payout_hold_reason: null, payout_hold_by: null }).where("driver_id", "=", boss.id).execute();
  await db().updateTable("drivers").set({ first_name: "Erik", last_name: "Lind", zone_ids: ["Z001"], fleet_id: fleetId }).where("driver_id", "=", member.id).execute();
  await mode("typed");
  await freshSignIn(boss);
  await freshSignIn(member);
  owner.session = await adminSession(owner);
  finance.session = await adminSession(finance);
});
async function adminSession(admin: Admin) {
  const extra = admin === owner ? { totpCode: ownerCode() } : {};
  const res = await sim.request("POST", "/admin/auth/sign-in", undefined, { email: admin.login, password: "a long e2e test password", ...extra }, { key: null });
  if (res.status !== 200) throw new Error(`admin sign-in ${res.status} ${JSON.stringify(res.body)}`);
  return { accessToken: res.body["accessToken"], refreshToken: res.body["refreshToken"] };
}

/** The save is refused with this answer, nothing is stored and no digit is in the answer or the database. */
async function refused(run: () => Promise<{ status: number; body: Json }>, status: number, reason: string) {
  const before = await rows();
  const res = await run();
  expect(answer(res), JSON.stringify(res.body)).toEqual([status, reason]);
  expect(await rows()).toEqual(before);
  for (const d of DIGITS) expect(JSON.stringify(res.body)).not.toContain(d);
  expect(await digitsAnywhere()).toEqual([]);
  return res;
}

describe("the driver's save and read", () => {
  it("none, then saved: masked back, encrypted in the row, no digit anywhere else", async () => {
    expect((await boss.get(PATH)).body).toEqual({ status: "none", state: "none", waitingPayouts: [{ amountMinor: 0, currency: "SEK" }] });
    const saved = await boss.put(PATH, se());
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const masked = { status: "saved", state: "in_review", waitingPayouts: [{ amountMinor: 0, currency: "SEK" }], kind: "se", country: "SE", last4: "2648", bankName: "SEB", changedAt: sim.clock.now.toISOString() };
    expect(saved.body).toEqual(masked);
    expect((await boss.get(PATH)).body).toEqual(masked);
    const { now, history } = await rows();
    expect([now.length, history.length]).toEqual([1, 1]);
    expect(now[0]!.ciphertext.toString("utf8")).not.toContain(SE.account);
    expect(await digitsAnywhere()).toEqual([]);
    expect(await holds(), "a first add with no money waiting starts no pause").toEqual([]);
  });
  it("an IBAN with a BIC", async () => {
    const saved = await boss.put(PATH, iban({ iban: { iban: "se45 5000 0000 0583 9825 7466", bic: "ESSESESS" } }));
    expect(saved.body).toMatchObject({ kind: "iban", country: "SE", last4: "7466", bankName: "SEB" });
    expect(await digitsAnywhere()).toEqual([]);
  });
  it("the same call again answers the same and stores nothing more; its stored hash is a keyed one", async () => {
    const key = `bank-key-${randomBytes(8).toString("hex")}`;
    const body = se();
    const first = await sim.request("PUT", PATH, boss.token, body, { key });
    const again = await sim.request("PUT", PATH, boss.token, body, { key });
    expect([first.status, again.status, again.body]).toEqual([200, 200, first.body]);
    expect((await rows()).history).toHaveLength(1);
    const { bodyHash } = await import("../../src/http/idempotency.js");
    const stored = await db().selectFrom("idempotency_keys").select("body_sha256").where("key", "=", key).executeTakeFirstOrThrow();
    expect(stored.body_sha256).not.toBe(bodyHash(body));
    expect(stored.body_sha256).not.toBe(createHash("sha256").update(JSON.stringify(body)).digest("hex"));
    expect(answer(await sim.request("PUT", PATH, boss.token, iban(), { key }))).toEqual([409, "idempotency_key_reused"]);
  });
  it("the same details saved again are no change: no pause, no new row", async () => {
    await pendingPayout();
    await boss.put(PATH, se());
    const before = [(await rows()).history.length, (await holds()).length];
    expect((await boss.put(PATH, se({ holderName: "ANNA SVENSSON" }))).status).toBe(200);
    expect([(await rows()).history.length, (await holds()).length]).toEqual(before);
  });
});

describe("two at once, and a body that is not JSON", () => {
  it("two different banks at the same moment: one after the other, the second starts the pause", async () => {
    const both = await Promise.all([boss.put(PATH, se()), boss.put(PATH, iban())]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    const { now, history } = await rows();
    expect(history).toHaveLength(2);
    expect(now[0]!.history_id).toBe(history[1]!.history_id);
    expect(await holds()).toHaveLength(1);
  });
  it("a broken body is refused without its text", async () => {
    const res = await fetch(`${sim.base}${PATH}`, { method: "PUT", headers: { authorization: `Bearer ${boss.token}`, "content-type": "application/json", "idempotency-key": "broken-body-key-0001" }, body: `{"accountNumber": "${SE.account}" x` });
    const text = await res.text();
    expect([res.status, text.includes(SE.account)]).toEqual([400, false]);
  });
});

describe("refused saves store nothing", () => {
  it.each<[string, Json, string]>([
    ["no holder", se({ holderName: " " }), "holder_missing"],
    ["holder left out", { kind: "se", se: { clearingNumber: SE.clearing, accountNumber: SE.account } }, "holder_missing"],
    ["a clearing number of no bank", se({ se: { clearingNumber: "1000", accountNumber: SE.account } }), "invalid_clearing"],
    ["a short account", se({ se: { clearingNumber: SE.clearing, accountNumber: "731" } }), "invalid_account"],
    ["a wrong IBAN", iban({ iban: { iban: "SE4650000000058398257466" } }), "invalid_iban"],
    ["a wrong BIC", iban({ iban: { iban: IBAN, bic: "NO" } }), "invalid_bic"],
    ["an IBAN of another country", iban({ iban: { iban: "DE89370400440532013000" } }), "iban_country_not_supported"],
    ["both kinds at once", { ...se(), iban: { iban: IBAN } }, "invalid_body"],
    ["an unknown kind", se({ kind: "cash" }), "invalid_body"],
    ["another name", se({ holderName: "Anna Lind" }), "holder_name_differs"],
  ])("%s", async (_what, body, reason) => {
    await refused(() => boss.put(PATH, body), 400, reason);
  });
  it("another name, a company's owner: the answer names the owner's own name, never what was typed", async () => {
    const res = await boss.put(PATH, se({ holderName: "Peter Holm" }));
    expect(res.body["details"]).toEqual(["whose:own", "first:Anna Maria", "last:Svensson"]);
    expect(JSON.stringify(res.body)).not.toContain("Holm");
  });
  it("a driver without a last name in Movera: refused", async () => {
    await db().updateTable("drivers").set({ last_name: "" }).where("driver_id", "=", boss.id).execute();
    await refused(() => boss.put(PATH, se()), 400, "holder_name_differs");
  });
  it("a zone on stripe, or that says nothing: bank_details_mode_stripe; the country's Standard turns no zone typed", async () => {
    await mode("stripe");
    await refused(() => boss.put(PATH, se()), 409, "bank_details_mode_stripe");
    await mode(undefined);
    await refused(() => boss.put(PATH, se()), 409, "bank_details_mode_stripe");
    await db().deleteFrom("config_live").where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").execute();
    const standard = await db().selectFrom("config_live").select("document").where("doc", "=", "driver_app_config").where("zone_id", "=", "standard-SE").executeTakeFirstOrThrow();
    await db().updateTable("config_live").set({ document: JSON.stringify({ ...(standard.document as Json), bankDetails: { mode: "typed" } }) }).where("doc", "=", "driver_app_config").where("zone_id", "=", "standard-SE").execute();
    await refused(() => boss.put(PATH, se()), 409, "bank_details_mode_stripe");
    expect((await boss.get("/driver/config?zoneId=Z001")).body["bankDetails"], "the app is not told typed either").toEqual({ mode: "stripe" });
    await db().updateTable("config_live").set({ document: JSON.stringify(standard.document) }).where("doc", "=", "driver_app_config").where("zone_id", "=", "standard-SE").execute();
  });
  it("a sign-in older than 10 minutes: reauth_required; a new sign-in goes through", async () => {
    later(11 * MIN);
    await refused(() => boss.put(PATH, se()), 403, "reauth_required");
    await freshSignIn(boss);
    expect((await boss.put(PATH, se())).status).toBe(200);
  });
  it("a cash-only country: bank_country_not_supported", async () => {
    await sql`INSERT INTO zones SELECT (jsonb_populate_record(z, '{"zone_id":"TNX","country":"TN","currency":"TND","time_zone":"Africa/Tunis"}'::jsonb)).* FROM zones z WHERE zone_id = 'Z001' ON CONFLICT DO NOTHING`.execute(db());
    await db().updateTable("drivers").set({ zone_ids: ["TNX"] }).where("driver_id", "=", boss.id).execute();
    await mode("typed", undefined, "TNX");
    await refused(() => boss.put(PATH, se()), 409, "bank_country_not_supported");
  });
  it("no key on the server: 503, nothing stored; a read still answers the masked fields", async () => {
    setBankKeys(null);
    await refused(() => boss.put(PATH, se()), 503, "bank_storage_unavailable");
    setBankKeys(keys);
    await boss.put(PATH, se());
    setBankKeys(null);
    expect((await boss.get(PATH)).body).toMatchObject({ status: "saved", last4: "2648", bankName: "SEB" });
    expect((await finance.get(adminPath(boss.id))).body).toMatchObject({ status: "saved", last4: "2648" });
  });
  it("only a signed-in driver", async () => {
    expect((await sim.request("GET", PATH, undefined)).status).toBe(401);
    expect((await sim.request("PUT", PATH, owner.token, se())).status).toBe(403);
  });
});

describe("a company's drivers (question A: strict until the owner answers)", () => {
  it("a driver who is not the owner cannot add a bank, also not with the owner's name", async () => {
    await refused(() => member.put(PATH, se()), 409, "company_driver_no_bank");
    await refused(() => member.put(PATH, se({ holderName: "Erik Lind" })), 409, "company_driver_no_bank");
  });
  it("the owner adds it, compared with the owner's own name; the company's name is refused (question B: strict)", async () => {
    const company = (await db().selectFrom("fleets").select("name").where("fleet_id", "=", fleetId).executeTakeFirstOrThrow()).name;
    await refused(() => boss.put(PATH, se({ holderName: company })), 400, "holder_name_differs");
    expect((await boss.put(PATH, se())).status).toBe(200);
  });
  it("a driver without a company is compared with the driver's own name", async () => {
    await db().updateTable("drivers").set({ fleet_id: null }).where("driver_id", "=", member.id).execute();
    const res = await refused(() => member.put(PATH, se()), 400, "holder_name_differs");
    expect(res.body["details"]).toEqual(["whose:own", "first:Erik", "last:Lind"]);
    expect((await member.put(PATH, se({ holderName: "Lind, Erik" }))).status).toBe(200);
  });
  it("a name changed later (question D: nothing changed today): the saved bank stays and the admin sees that the name differs", async () => {
    await boss.put(PATH, se());
    expect((await finance.get(adminPath(boss.id))).body["nameDiffers"]).toBe(false);
    await db().updateTable("drivers").set({ last_name: "Holm" }).where("driver_id", "=", boss.id).execute();
    expect((await finance.get(adminPath(boss.id))).body).toMatchObject({ status: "saved", nameDiffers: true });
  });
});

describe("a pause after a change", () => {
  it("a change: the bank pause of the setting, the notices with the last 4 only, a history row", async () => {
    await boss.put(PATH, se());
    later(MIN);
    const changed = await boss.put(PATH, iban());
    expect(changed.body["holdUntil"]).toBe(new Date(sim.clock.now.getTime() + 72 * HOUR).toISOString());
    const [hold] = await holds();
    expect([hold!.old_last4, hold!.new_last4, hold!.bank_name]).toEqual(["2648", "7466", "SEB"]);
    const notices = await db().selectFrom("bank_change_notices").selectAll().where("driver_id", "=", boss.id).execute();
    expect(notices.map((x) => x.channel)).toContain("sms");
    for (const x of notices) expect(x.text).toContain("7466");
    expect((await rows()).history.map((h) => h.last4)).toEqual(["2648", "7466"]);
    expect(await digitsAnywhere()).toEqual([]);
    const view = (await finance.get(adminPath(boss.id))).body;
    expect(view["history"].map((h: Json) => h["last4"])).toEqual(["7466", "2648"]);
    expect(view["holdUntil"]).toBe(changed.body["holdUntil"]);
    expect(view["notices"]).toContainEqual({ channel: "app", status: "sent" });
  });
  it("a first add with a payout waiting, or with unpaid earnings: a pause", async () => {
    await pendingPayout();
    await boss.put(PATH, se());
    expect(await holds()).toHaveLength(1);
  });
  it("a first add with a payout of 0 or less: no pause", async () => {
    await pendingPayout(-500);
    await boss.put(PATH, se());
    expect(await holds()).toEqual([]);
  });
});

describe("a phone or e-mail changed in the last 72 hours", () => {
  it("the real phone change is kept, a save is refused, the admins see one alert and the old number gets one notice", async () => {
    // The new number belongs to nobody.
    await db().updateTable("riders").set({ phone: "+46700009999" }).where("phone", "=", TEST_PHONES[5]!).execute();
    const start = await boss.post("/account/phone/change", { phone: TEST_PHONES[5]! });
    expect(start.status, JSON.stringify(start.body)).toBe(200);
    const done = await boss.post("/account/phone/verify", { phone: TEST_PHONES[5]!, sessionId: start.body["sessionId"], code: TEST_CODE });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(await db().selectFrom("driver_contact_changes").select(["driver_id", "what", "old_value"]).execute()).toEqual([{ driver_id: boss.id, what: "phone", old_value: TEST_PHONES[0]! }]);
    await db().deleteFrom("outbound_notices").execute();
    const auditsBefore = (await audits("bank_details.save_refused")).length;
    await refused(() => boss.put(PATH, se()), 409, "recent_contact_change");
    await refused(() => boss.put(PATH, se()), 409, "recent_contact_change");
    expect(await alerts()).toHaveLength(1);
    expect((await alerts())[0]).toMatchObject({ driver_id: boss.id, zone_id: "Z001" });
    expect(await db().selectFrom("outbound_notices").select(["channel", "to_address", "kind"]).execute()).toEqual([{ channel: "sms", to_address: TEST_PHONES[0]!, kind: "bank_save_refused" }]);
    expect((await audits("bank_details.save_refused")).length).toBe(auditsBefore + 2);
    expect((await finance.get(adminPath(boss.id))).body["notices"]).toEqual([{ channel: "sms_old", status: "pending" }]);
    later(73 * HOUR);
    const session = await sim.signIn(TEST_PHONES[5]!, "driver");
    const res = await sim.request("PUT", PATH, session.accessToken, se());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await cardJobRun(db(), later(MIN));
    expect(await db().selectFrom("driver_contact_changes").selectAll().execute(), "the old number is kept no longer than needed").toEqual([]);
  });
  it("another driver's change does not count", async () => {
    await db().insertInto("driver_contact_changes").values({ driver_id: member.id, what: "email", old_value: "old@example.test", changed_at: sim.clock.now }).execute();
    expect((await boss.put(PATH, se())).status).toBe(200);
  });
});

describe("the admin", () => {
  it("reads the masked fields only, with finance.read and inside the zones", async () => {
    expect((await finance.get(adminPath(boss.id))).body).toEqual({ status: "none", state: "none", history: [], notices: [] });
    await boss.put(PATH, se());
    const res = await finance.get(adminPath(boss.id));
    expect(res.body).toMatchObject({ status: "saved", kind: "se", country: "SE", last4: "2648", bankName: "SEB", nameDiffers: false });
    for (const d of [...DIGITS, "Svensson", SE.clearing]) expect(JSON.stringify(res.body)).not.toContain(d);
    const elsewhere = await sim.admin("finance", ["Z009"]);
    expect(answer(await elsewhere.get(adminPath(boss.id)))).toEqual([403, "zone_out_of_scope"]);
    expect((await (await sim.admin("config")).get(adminPath(boss.id))).status).toBe(403);
  });
  it("a Super admin with a reason and a fresh code sees it once: no-store, one audit row without a digit", async () => {
    await boss.put(PATH, se());
    await db().updateTable("drivers").set({ payout_hold_at: sim.clock.now, payout_hold_reason: "test", payout_hold_by: "test" }).where("driver_id", "=", boss.id).execute();
    const before = (await audits("bank_details.reveal")).length;
    const code = ownerCode();
    const res = await reveal(owner, { reason: "pay by hand", totpCode: code });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.body).toMatchObject({ kind: "se", holderName: "Anna Svensson", se: { clearingNumber: SE.clearing, accountNumber: SE.account }, manualHold: true, nameDiffers: false });
    const rowsNow = await audits("bank_details.reveal");
    expect(rowsNow).toHaveLength(before + 1);
    expect(rowsNow.at(-1)!.detail).toEqual({ reason: "pay by hand" });
    expect(await digitsAnywhere()).toEqual([]);
    expect(answer(await reveal(owner, { reason: "pay by hand", totpCode: code })), "the same code again").toEqual([403, "invalid_totp_code"]);
  });
  it("an IBAN, with the end of a running pause", async () => {
    await pendingPayout();
    const saved = await boss.put(PATH, iban({ iban: { iban: IBAN, bic: "ESSESESS" } }));
    const res = await reveal(owner, { reason: "pay by hand", totpCode: ownerCode() });
    expect(res.body).toMatchObject({ kind: "iban", iban: { iban: IBAN, bic: "ESSESESS" }, holdUntil: saved.body["holdUntil"], changedAt: saved.body["changedAt"] });
  });
  it("without a code, a reason, the Super role or two-step sign-in: refused, nothing answered", async () => {
    await boss.put(PATH, se());
    const before = (await audits("bank_details.reveal")).length;
    expect(answer(await reveal(owner, { reason: "pay by hand" }))).toEqual([403, "invalid_totp_code"]);
    expect(answer(await reveal(owner, { totpCode: ownerCode() }))).toEqual([400, "reason_required"]);
    expect(answer(await reveal(finance, { reason: "pay by hand", totpCode: "123456" }))).toEqual([403, "super_admin_only"]);
    expect(answer(await reveal(await sim.admin("super"), { reason: "pay by hand", totpCode: "123456" }))).toEqual([403, "totp_not_enrolled"]);
    expect((await audits("bank_details.reveal")).length).toBe(before);
  });
  it("nothing saved: 404; no key: 503 and the code is not used up", async () => {
    expect((await reveal(owner, { reason: "pay by hand", totpCode: ownerCode() })).status).toBe(404);
    await boss.put(PATH, se());
    setBankKeys(null);
    const code = ownerCode();
    expect(answer(await reveal(owner, { reason: "pay by hand", totpCode: code }))).toEqual([503, "bank_storage_unavailable"]);
    setBankKeys(keys);
    expect((await reveal(owner, { reason: "pay by hand", totpCode: code })).status).toBe(200);
  });
  it("ten in an hour, the eleventh is 429; the Super admins get one alert from the fifth", async () => {
    await boss.put(PATH, se());
    const alertRows = (await audits("bank_details.reveal_alert")).length;
    for (let i = 1; i <= 10; i++) {
      expect((await reveal(owner, { reason: "pay by hand", totpCode: ownerCode() })).status, `reveal ${i}`).toBe(200);
      expect((await alerts()).length, `alerts after ${i}`).toBe(i < 5 ? 0 : 1);
    }
    expect(answer(await reveal(owner, { reason: "pay by hand", totpCode: ownerCode() }))).toEqual([429, "reveal_limit"]);
    expect((await audits("bank_details.reveal_alert")).length).toBe(alertRows + 1);
    later(HOUR);
    owner.session = await adminSession(owner);
    expect((await reveal(owner, { reason: "pay by hand", totpCode: ownerCode() })).status).toBe(200);
  });
});

describe("one way only: a typed zone sends no Stripe transfer", () => {
  const account = () => db().insertInto("driver_payout_accounts").values({ driver_id: boss.id, account_id: `acct_${boss.id}`, status: "active", created_at: sim.clock.now, updated_at: sim.clock.now }).execute();
  it("typed, an active Stripe account, a pending payout and bankPayouts.on: no transfer; Mark as paid works; stripe again: sent", async () => {
    await account();
    await mode("typed", true);
    const id = await pendingPayout();
    const second = await pendingPayout(2000);
    await cardJobRun(db(), sim.clock.now);
    expect(fake.ops("transfer")).toEqual([]);
    // v0.18.332 (driverBankDetails.approvedBank.payoutDay): paid by hand, the weekly day is shown.
    expect((await boss.get("/driver/payout-account")).body["nextPayoutAt"]).toEqual(expect.any(String));
    const paid = await owner.post(`/admin/payouts/${id}/paid`, {});
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    await mode("stripe", true);
    await cardJobRun(db(), later(10 * MIN));
    expect(fake.ops("transfer").map((c) => (c["metadata"] as Json)["payoutId"])).toEqual([second]);
  });
  it("saving a bank moves no money and marks nothing paid", async () => {
    const id = await pendingPayout();
    await boss.put(PATH, se());
    await cardJobRun(db(), sim.clock.now);
    expect(fake.ops("transfer")).toEqual([]);
    expect((await db().selectFrom("payouts").select("status").where("payout_id", "=", id).executeTakeFirstOrThrow()).status).toBe("pending");
  });
});

describe("keys, logs and the erase", () => {
  it("a new key: old rows are still read, then encrypted with the new one; the old key can go", async () => {
    await boss.put(PATH, se());
    const next = randomBytes(32).toString("base64");
    const both = bankKeysFrom({ ...env, BANK_DETAILS_KEYS: `${next},${env.BANK_DETAILS_KEYS}` })!;
    setBankKeys(both);
    expect((await reveal(owner, { reason: "pay by hand", totpCode: ownerCode() })).body["se"]["accountNumber"]).toBe(SE.account);
    expect(await reencryptBankDetails(db())).toBe(2);
    expect(await reencryptBankDetails(db())).toBe(0);
    setBankKeys(bankKeysFrom({ ...env, BANK_DETAILS_KEYS: next })!);
    expect((await reveal(owner, { reason: "pay by hand", totpCode: ownerCode() })).body["se"]["accountNumber"]).toBe(SE.account);
  });
  it("a row moved to another driver does not open", async () => {
    await boss.put(PATH, se());
    await db().updateTable("driver_bank_details").set({ driver_id: member.id }).execute();
    expect(answer(await owner.post(`${adminPath(member.id)}/reveal`, { reason: "pay by hand", totpCode: ownerCode() }))).toEqual([503, "bank_storage_unavailable"]);
  });
  it("a good save, a refused one, a reveal and a server error: no digit and no name in the log", async () => {
    const lines: string[] = [];
    const app = await buildApp({ env: sim.env, db: db(), clock: () => sim.clock.now, logger: { stream: new Writable({ write: (c, _e, done) => (lines.push(String(c)), done()) }) } });
    try {
      const send = (method: "PUT" | "POST", url: string, token: string, payload: Json) => app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": `log-key-${randomBytes(8).toString("hex")}` }, payload });
      setBankKeys(keys);
      expect((await send("PUT", PATH, boss.token, se())).statusCode).toBe(200);
      expect((await send("PUT", PATH, boss.token, se({ holderName: "Peter Holm" }))).statusCode).toBe(400);
      expect((await send("POST", `${adminPath(boss.id)}/reveal`, owner.token, { reason: "pay by hand", totpCode: ownerCode() })).statusCode).toBe(200);
      await sql`ALTER TABLE driver_bank_details_history ADD CONSTRAINT bank_test_fail CHECK (last4 <> '7466')`.execute(db());
      try {
        expect((await send("PUT", PATH, boss.token, iban())).statusCode).toBe(500);
      } finally {
        await sql`ALTER TABLE driver_bank_details_history DROP CONSTRAINT bank_test_fail`.execute(db());
      }
      const log = lines.join("");
      expect(log.length).toBeGreaterThan(0);
      for (const d of [...DIGITS, "Holm", "Svensson"]) expect(log).not.toContain(d);
    } finally {
      await app.close();
      setBankKeys(keys);
      setCardStripe(fake.api);
    }
  });
  it("the driver's erase removes the numbers, the name, the history and the old contacts", async () => {
    await boss.put(PATH, se());
    await db().insertInto("driver_contact_changes").values({ driver_id: boss.id, what: "phone", old_value: "+46700000000", changed_at: sim.clock.now }).execute();
    await db().insertInto("outbound_notices").values({ channel: "sms", to_address: "+46700000000", kind: "bank_save_refused", language: "sv", status: "pending_provider", created_at: sim.clock.now }).execute();
    await scheduleForErase(db(), boss.id, sim.clock.now);
    await eraseAccount(db(), boss.id, sim.clock.now);
    expect(await rows()).toEqual({ now: [], history: [] });
    expect(await db().selectFrom("driver_contact_changes").selectAll().execute()).toEqual([]);
    expect(await db().selectFrom("outbound_notices").selectAll().execute()).toEqual([]);
  });
  it("the erase leaves another person's waiting notices to a number the driver had before, and removes the bank notice written to it", async () => {
    const old = "+46700000001";
    await db().deleteFrom("outbound_notices").execute();
    await db().insertInto("driver_contact_changes").values({ driver_id: member.id, what: "phone", old_value: old, changed_at: sim.clock.now }).execute();
    const notice = (kind: string) => ({ channel: "sms" as const, to_address: old, kind, language: "sv", status: "pending_provider" as const, created_at: sim.clock.now });
    await db().insertInto("outbound_notices").values([notice("phone_changed"), notice("bank_save_refused")]).execute();
    await scheduleForErase(db(), member.id, sim.clock.now);
    await eraseAccount(db(), member.id, sim.clock.now);
    expect((await db().selectFrom("outbound_notices").select("kind").execute()).map((r) => r.kind)).toEqual(["phone_changed"]);
  });
});
