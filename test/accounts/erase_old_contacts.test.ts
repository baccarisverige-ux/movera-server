import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";
import { readEnv } from "../../src/env.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver } from "../support/seed.js";
import { FakeCodeSms } from "../support/smsSignIn.js";

/**
 * Owner 2026-12-25 ("Yes, 30 days"): when an account is erased, the phone numbers and e-mails the person had before go
 * too, and so does a number he typed for a change and never confirmed. Only his own rows; other people's rows stay.
 * Numbers are from the PTS fiction range, the SMS company and the e-mail service are fakes.
 */

let database: TestDatabase;
let app: FastifyInstance;
const sms = new FakeCodeSms();
const mails: Array<{ to: string; text: string }> = [];
const email = { name: "fake", send: async (m: { to: string; subject: string; text: string }) => (mails.push(m), { accepted: true, status: 200 }) };
const clock = { now: new Date("2026-11-19T09:00:00Z") };
const advance = (seconds: number) => (clock.now = new Date(clock.now.getTime() + seconds * 1000));
const HOUR = 3_600;
const DAY = 24 * HOUR;
type Who = "rider" | "driver";
let n = 10;
/** A number nobody has used in this file. */
const number = () => `+467017406${++n}`;
let calls = 0;

const post = async (url: string, payload: unknown, token?: string, want = 200) => {
  const id = ++calls;
  const headers = { "content-type": "application/json", "idempotency-key": `old-contacts-${String(id).padStart(8, "0")}`, ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const res = await app.inject({ method: "POST", url: `/api/v1${url}`, remoteAddress: `198.51.${Math.floor(id / 250)}.${id % 250}`, headers, payload: payload as object });
  expect(res.statusCode, `${url} ${res.body}`).toBe(want);
  return res.json();
};
async function signIn(phone: string, who: Who): Promise<string> {
  advance(HOUR + 60);
  const c = await post("/auth/otp/request", { phone, app: who });
  return (await post("/auth/otp/verify", { phone, sessionId: c.sessionId, code: sms.lastCode() })).accessToken;
}
async function changeEmail(phone: string, who: Who, address: string) {
  const token = await signIn(phone, who);
  const c = await post("/account/email/change", { email: address }, token);
  await post("/account/email/verify", { challengeId: c.challengeId, code: /\d{4,8}/.exec(mails.at(-1)!.text)![0] }, token);
}
async function changePhone(phone: string, who: Who, to: string) {
  const token = await signIn(phone, who);
  const c = await post("/account/phone/change", { phone: to }, token);
  await post("/account/phone/verify", { phone: to, sessionId: c.sessionId, code: sms.lastCode() }, token);
}
async function askDeletion(phone: string, who: Who) {
  await post(who === "rider" ? "/account/deletion" : "/driver/account/deletion", {}, await signIn(phone, who), 202);
}
async function erase(phone: string, who: Who) {
  await askDeletion(phone, who);
  advance(31 * DAY);
  expect((await eraseDueAccounts(database.db, clock.now)).erased).toBe(1);
}
const idOf = async (who: Who, phone: string) =>
  (await sql<{ id: string }>`SELECT ${sql.ref(`${who}_id`)} AS id FROM ${sql.table(`${who}s`)} WHERE phone = ${phone}`.execute(database.db)).rows[0]!.id;

/** The tables that hold `value` anywhere in a row, with how many rows. Reads every table, so a new one is seen too. */
async function whereIs(value: string): Promise<Record<string, number>> {
  const found: Record<string, number> = {};
  const { rows } = await sql<{ name: string }>`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`.execute(database.db);
  expect(rows.length).toBeGreaterThan(100);
  for (const { name } of rows) {
    const count = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM ${sql.table(name)} t WHERE position(${value} in to_jsonb(t)::text) > 0`.execute(database.db)).rows[0]!.n;
    if (count > 0) found[name] = count;
  }
  return found;
}
const invite = (id: string, phone: string, driverId: string | null = null, at = clock.now) =>
  sql`INSERT INTO fleet_invitations (invitation_id, fleet_id, direction, driver_id, phone, expires_at, created_at) VALUES (${id}, 'flt_old', 'owner_invite', ${driverId}, ${phone}, ${at}, ${at})`.execute(database.db);
const waitlist = (phone: string, who: Who, first = clock.now, last = first) =>
  sql`INSERT INTO sign_in_waitlist (phone, app, first_at, last_at) VALUES (${phone}, ${who}, ${first}, ${last})`.execute(database.db);

beforeAll(async () => {
  database = await freshDatabase();
  const env = readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: "erase-old-contacts".padEnd(48, "e"), RATE_LIMIT_WRITES_PER_ADDRESS_PER_MINUTE: "0", RATE_LIMIT_WRITES_PER_USER_PER_MINUTE: "0" });
  app = await buildApp({ env, logger: false, db: database.db, clock: () => clock.now, signInSms: sms, email } as Parameters<typeof buildApp>[0]);
  const document = JSON.stringify({ country: "SE", smsSignIn: { enabled: true, dailyCap: 1000 }, accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } });
  await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 3, document, published_at: clock.now, published_by: null }).execute();
  const owner = await insertDriver(database.db);
  await sql`INSERT INTO fleets (fleet_id, name, org_number, country, city_id, zone_id, owner_driver_id) VALUES ('flt_old', 'Nord AB', '5560000000', 'SE', 'stockholm', 'Z001', ${owner})`.execute(database.db);
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe.each(["rider", "driver"] as const)("the erase of a %s", (who) => {
  // A driver's replaced contact is also kept 72 hours beside his typed bank details (0249); it goes with his erase.
  const kept = who === "driver" ? ["driver_contact_changes"] : [];

  it("takes every number and e-mail he had before, and leaves his current ones nowhere as today", async () => {
    const [first, second, last] = [number(), number(), number()];
    const mail = (k: string) => `${k}.${who}@example.se`;
    await invite(`inv_${who}`, first);
    await waitlist(first, who);
    await changeEmail(first, who, mail("first"));
    await changeEmail(first, who, mail("second"));
    await changePhone(first, who, second);
    await changeEmail(second, who, mail("last"));
    await changePhone(second, who, last);
    // Before the erase the old contacts are there (the search finds them).
    expect(Object.keys(await whereIs(first))).toEqual([...kept, "fleet_invitations", "otp_sessions", "outbound_notices", "sign_in_waitlist", "sms_outbox"]);
    expect(Object.keys(await whereIs(mail("first")))).toEqual([...kept, "email_changes", "outbound_notices"]);
    await erase(last, who);
    const left: Record<string, unknown> = {};
    for (const value of [first, second, last, mail("first"), mail("second"), mail("last")]) left[value] = await whereIs(value);
    expect(left).toEqual({ [first]: {}, [second]: {}, [last]: {}, [mail("first")]: {}, [mail("second")]: {}, [mail("last")]: {} });
  });

  it("takes a number and an e-mail he typed and never confirmed", async () => {
    const [mine, typed] = [number(), number()];
    const token = await signIn(mine, who);
    await post("/account/phone/change", { phone: typed }, token);
    await post("/account/email/change", { email: `typed.${who}@example.se` }, token);
    expect(Object.keys(await whereIs(typed))).toEqual(["otp_sessions", "sms_outbox"]);
    await erase(mine, who);
    expect([await whereIs(typed), await whereIs(`typed.${who}@example.se`)]).toEqual([{}, {}]);
  });

  it("takes a typed number whose SMS the company refused", async () => {
    const [mine, typed] = [number(), number()];
    const token = await signIn(mine, who);
    sms.next = { accepted: false, status: 400 };
    await post("/account/phone/change", { phone: typed }, token, 503);
    sms.next = { accepted: true, ref: "fake-ref" };
    expect(Object.keys(await whereIs(typed))).toEqual(["otp_sessions", "sms_outbox"]);
    await erase(mine, who);
    expect(await whereIs(typed)).toEqual({});
  });

  it("finds the old contacts of a change saved before the rows carried the person", async () => {
    const [old, now] = [number(), number()];
    await changePhone(old, who, now);
    const columns = await sql<{ n: number }>`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'outbound_notices' AND column_name IN ('actor', 'subject_id')`.execute(database.db);
    if (columns.rows[0]!.n === 2) await sql`UPDATE outbound_notices SET actor = NULL, subject_id = NULL WHERE to_address = ${old}`.execute(database.db);
    await erase(now, who);
    expect(await whereIs(old)).toEqual({});
  });

  it("keeps the rows of the person who has the old number now", async () => {
    const [shared, moved] = [number(), number()];
    await changePhone(shared, who, moved);
    await askDeletion(moved, who);
    advance(DAY);
    await signIn(shared, who);
    await invite(`inv_new_${who}`, shared, who === "driver" ? await idOf("driver", shared) : null);
    await waitlist(shared, who);
    advance(30 * DAY);
    expect((await eraseDueAccounts(database.db, clock.now)).erased).toBe(1);
    // One sign-in of the new person: one code, one SMS; the first person's rows at that number are gone.
    expect(await whereIs(shared)).toEqual({ [`${who}s`]: 1, fleet_invitations: 1, otp_sessions: 1, sign_in_waitlist: 1, sms_outbox: 1 });
  });

  it("keeps the rows of a person who had the number before him and still has an account", async () => {
    const [shared, earlierNow, hisNow] = [number(), number(), number()];
    await changePhone(shared, who, earlierNow);
    const earlier = await whereIs(shared);
    expect(Object.keys(earlier)).toEqual([...kept, "otp_sessions", "outbound_notices", "sms_outbox"]);
    await changePhone(shared, who, hisNow);
    await erase(hisNow, who);
    expect(await whereIs(shared)).toEqual(earlier);
    // And they go with that person's own erase.
    await erase(earlierNow, who);
    expect(await whereIs(shared)).toEqual({});
  });

  it("leaves a message row alone when two people could be meant", async () => {
    const [old, now] = [number(), number()];
    await changePhone(old, who, now);
    await sql`INSERT INTO notifications (notification_id, audience, subject_id, kind, title, body, created_at) SELECT ${`ntf_twin_${who}`}, ${who}, 'someone_else', 'phone_changed', 't', 'b', created_at FROM outbound_notices WHERE to_address = ${old}`.execute(database.db);
    const columns = await sql<{ n: number }>`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'outbound_notices' AND column_name IN ('actor', 'subject_id')`.execute(database.db);
    if (columns.rows[0]!.n === 2) await sql`UPDATE outbound_notices SET actor = NULL, subject_id = NULL WHERE to_address = ${old}`.execute(database.db);
    await erase(now, who);
    expect((await whereIs(old))["outbound_notices"]).toBe(1);
  });
});

it("one person with both accounts on one number: the driver account keeps its invitation when the rider account goes", async () => {
  const [both, riderNow] = [number(), number()];
  await signIn(both, "driver");
  await invite("inv_both", both, await idOf("driver", both));
  await changePhone(both, "rider", riderNow);
  await erase(riderNow, "rider");
  const left = await whereIs(both);
  expect([left["drivers"], left["fleet_invitations"], left["outbound_notices"]]).toEqual([1, 1, undefined]);
});

it("the audit line of the erase has counts only, never a number or an address", async () => {
  const [old, now] = [number(), number()];
  await changeEmail(old, "rider", "audit.old@example.se");
  await changePhone(old, "rider", now);
  await erase(now, "rider");
  const row = await sql<{ detail: { counts: Record<string, number> } }>`SELECT detail FROM admin_audit WHERE action = 'account.erase' ORDER BY audit_id DESC LIMIT 1`.execute(database.db);
  const { counts } = row.rows[0]!.detail;
  expect(Object.values(counts).every((v) => typeof v === "number")).toBe(true);
  expect(JSON.stringify(row.rows[0]!.detail)).not.toMatch(/\+467|example\.se/);
  expect(counts["old_outbound_notices"]).toBe(1);
  expect(counts["old_otp_sessions"]).toBeGreaterThan(0);
});
