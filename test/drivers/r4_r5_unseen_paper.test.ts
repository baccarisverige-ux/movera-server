/**
 * R4 (route 13), R5 (route 16) (owner 2026-12-24, PROOF-ORDER.md): staff approve a paper nobody saw. Red tests by L
 * (account 2, Fable 1), l_red_13_16_48_49 (its R7 part belongs to 3B's line), server main 2ae0a5f1.
 */
import { signup } from "../support/seed.js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { audit } from "../../src/admin/audit.js";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, signIn, testWorld } from "../support/world.js";

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-11-25T09:00:00Z") };
let sup: { headers: Record<string, string> };
let driverId = "";
let H: Record<string, string> = {};

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  sup = await adminSession(app, database.db, "super", { now: clock.now });
  H = (await signIn(app, TEST_PHONES[0]!, "driver")).headers;
  const res = await call(app, "POST", "/driver/onboarding", H, signup({ firstName: "Sarah", lastName: "Benali", dateOfBirth: "1988-04-01", email: "sarah@example.fr", country: "FR", cityId: "paris", language: "fr", accountType: "driver", termsAccepted: true }));
  expect(res.statusCode, res.body).toBe(200);
  driverId = res.json().driverId;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

/** A small PNG whose 21st byte tells the two files apart. */
const png = (fill: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, fill)]);
function upload(type: string, key: string, fill: number) {
  const b = "----l-red";
  const payload = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="type"\r\n\r\n${type}\r\n`), Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="doc.png"\r\nContent-Type: image/png\r\n\r\n`), png(fill), Buffer.from(`\r\n--${b}--\r\n`)]);
  return app.inject({ method: "POST", url: "/api/v1/driver/documents", headers: { ...H, "content-type": `multipart/form-data; boundary=${b}`, "idempotency-key": key }, payload });
}
const fileSeen = async (id: string) => (await app.inject({ method: "GET", url: `/api/v1/admin/documents/${id}/file`, headers: sup.headers })).rawPayload[20];
const statusOf = async (id: string) => (await database.db.selectFrom("documents").select("status").where("document_id", "=", id).executeTakeFirstOrThrow()).status;

describe("R4 / R5: a paper uploaded after the admin opened the file is never approved by that review", () => {
  it("R4 (route 13): POST /admin/documents/{id}/review after a newer upload is refused and the document stays in review", async () => {
    const a = await upload("driving_license", "l-red-key-a-00000001", 3);
    expect(a.statusCode, a.body).toBe(201);
    const id = a.json().documentId;
    expect(await fileSeen(id)).toBe(3); // the admin opens file A
    const b = await upload("driving_license", "l-red-key-b-00000002", 7); // the driver uploads file B
    expect(b.statusCode, b.body).toBe(201);
    expect(b.json().documentId).toBe(id);
    // The admin approves what he saw (file A). Today: 200, and file B (never seen) is the approved one.
    const res = await call(app, "POST", `/admin/documents/${id}/review`, sup.headers, { decision: "approved", expiresAt: "2029-01-01T00:00:00Z" });
    expect(res.statusCode, res.body).not.toBe(200);
    expect(await statusOf(id)).toBe("in_review");
  });
  it("R5 (route 16): POST /admin/drivers/{id}/bank/review after newer bank details is refused", async () => {
    const a = await upload("bank_statement", "l-red-key-c-00000003", 3);
    expect(a.statusCode, a.body).toBe(201);
    const id = a.json().documentId;
    expect(await fileSeen(id)).toBe(3);
    const b = await upload("bank_statement", "l-red-key-d-00000004", 7);
    expect(b.statusCode, b.body).toBe(201);
    const res = await call(app, "POST", `/admin/drivers/${driverId}/bank/review`, sup.headers, { decision: "approved" });
    expect(res.statusCode, res.body).not.toBe(200);
    expect(await statusOf(id)).toBe("in_review");
  });
});

describe("R4 / R5: what still works", () => {
  it("after opening the new file again, Approve approves it (the file the admin saw)", async () => {
    const a = await upload("national_id", "r45-key-e-00000005", 3);
    const id = a.json().documentId;
    expect(await fileSeen(id)).toBe(3);
    expect((await upload("national_id", "r45-key-f-00000006", 7)).statusCode).toBe(201);
    const refused = await call(app, "POST", `/admin/documents/${id}/review`, sup.headers, { decision: "approved", expiresAt: "2029-01-01T00:00:00Z" });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().code).toBe("version_mismatch");
    expect(refused.json().projection).toMatchObject({ documentId: id, status: "in_review" });
    expect(await fileSeen(id)).toBe(7);
    const ok = await call(app, "POST", `/admin/documents/${id}/review`, sup.headers, { decision: "approved", expiresAt: "2029-01-01T00:00:00Z" });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await statusOf(id)).toBe("approved");
  });

  it("a renewal sent again after the admin opened it is not approved; opened again, it is", async () => {
    const id = (await database.db.selectFrom("documents").select("document_id").where("driver_id", "=", driverId).where("type", "=", "national_id").executeTakeFirstOrThrow()).document_id;
    const r1 = await upload("national_id", "r45-key-g-00000007", 4);
    expect(r1.statusCode, r1.body).toBe(201);
    const renewalId = r1.json().documentId as string;
    expect(r1.json().renewalOf).toBe(id);
    expect(await fileSeen(renewalId)).toBe(4);
    expect((await upload("national_id", "r45-key-h-00000008", 9)).statusCode).toBe(201);
    const refused = await call(app, "POST", `/admin/documents/${renewalId}/review`, sup.headers, { decision: "approved", expiresAt: "2029-01-01T00:00:00Z" });
    expect(refused.statusCode, refused.body).toBe(409);
    expect((await database.db.selectFrom("document_renewals").select("status").where("renewal_id", "=", renewalId).executeTakeFirstOrThrow()).status).toBe("in_review");
    expect(await fileSeen(renewalId)).toBe(9);
    const ok = await call(app, "POST", `/admin/documents/${renewalId}/review`, sup.headers, { decision: "approved", expiresAt: "2029-01-01T00:00:00Z" });
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it("Reject still works after a newer upload (only Approve is bound to the file opened)", async () => {
    const a = await upload("vtc_card", "r45-key-i-00000009", 3);
    const id = a.json().documentId;
    expect(await fileSeen(id)).toBe(3);
    expect((await upload("vtc_card", "r45-key-j-00000010", 7)).statusCode).toBe(201);
    const res = await call(app, "POST", `/admin/documents/${id}/review`, sup.headers, { decision: "rejected", note: "Blurred" });
    expect(res.statusCode, res.body).toBe(200);
    expect(await statusOf(id)).toBe("rejected");
  });
});


describe("A 2 (owner 2026-12-25): a paper with a file is approved only by an admin who opened that file", () => {
  const approve = (id: string, headers = sup.headers) => call(app, "POST", `/admin/documents/${id}/review`, headers, { decision: "approved", expiresAt: "2029-01-01T00:00:00Z" });

  it("a document: Approve without opening is refused with not_opened; opened, it is approved", async () => {
    const id = (await upload("profile_photo", "a2-key-k-00000011", 3)).json().documentId as string;
    const refused = await approve(id);
    expect([refused.statusCode, refused.json().reason], refused.body).toEqual([409, "not_opened"]);
    expect(await statusOf(id)).toBe("in_review");
    expect(await fileSeen(id)).toBe(3);
    expect((await approve(id)).statusCode).toBe(200);
    expect(await statusOf(id)).toBe("approved");
  });

  it("another admin's opening does not count, and an opening saved without a version neither", async () => {
    const id = (await upload("driving_license", "a2-key-l-00000012", 5)).json().documentId as string;
    const other = await adminSession(app, database.db, "super", { now: clock.now });
    expect(await fileSeen(id)).toBe(5);
    expect((await approve(id, other.headers)).json().reason).toBe("not_opened");
    // An opening written before R4 / R5: the audit has no version, so it does not say which file was seen.
    await database.db.transaction().execute((trx) => audit(trx, { adminId: other.adminId, action: "document.file", targetType: "document", targetId: id, zoneId: null, detail: { driverId, type: "driving_license" }, at: clock.now }));
    expect((await approve(id, other.headers)).json().reason).toBe("not_opened");
    expect(await statusOf(id)).toBe("in_review");
  });

  it("a renewal: Approve without opening its file is refused", async () => {
    const renewal = (await upload("national_id", "a2-key-m-00000013", 6)).json();
    const other = await adminSession(app, database.db, "super", { now: clock.now });
    expect(renewal.renewalOf).toBeTruthy();
    expect((await approve(renewal.documentId as string, other.headers)).json().reason).toBe("not_opened");
    expect((await app.inject({ method: "GET", url: `/api/v1/admin/documents/${renewal.documentId}/file`, headers: other.headers })).statusCode).toBe(200);
    expect((await approve(renewal.documentId as string, other.headers)).statusCode).toBe(200);
  });

  it.each(["the new file first, the current one last", "the current file first, the new one last"])("Compare and review opens both files (%s): the renewal he opened is approved", async (order) => {
    const newFirst = order.startsWith("the new");
    const key = newFirst ? "p" : "q";
    const renewal = (await upload("national_id", `a2-key-${key}-00000016`, 7)).json();
    expect(renewal.renewalOf).toBeTruthy();
    const other = await adminSession(app, database.db, "super", { now: clock.now });
    const open = async (id: string) => expect((await app.inject({ method: "GET", url: `/api/v1/admin/documents/${id}/file`, headers: other.headers })).statusCode).toBe(200);
    const [renewalId, currentId] = [renewal.documentId as string, renewal.renewalOf as string];
    for (const id of newFirst ? [renewalId, currentId] : [currentId, renewalId]) await open(id);
    // A file sent again after he opened both is still refused, whichever he opened last.
    expect((await upload("national_id", `a2-key-${key}-00000017`, 8)).statusCode).toBe(201);
    const stale = await approve(renewalId, other.headers);
    expect([stale.statusCode, stale.json().code], stale.body).toEqual([409, "version_mismatch"]);
    for (const id of newFirst ? [renewalId, currentId] : [currentId, renewalId]) await open(id);
    const ok = await approve(renewalId, other.headers);
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it("the bank paper: refused until opened; Reject needs no opening", async () => {
    const other = await adminSession(app, database.db, "super", { now: clock.now });
    // v0.18.332 (driverBankDetails.review): the bank statement alone is marked clear (an older page's "approved" makes it
    // clear); the bank itself is decided with the typed details in a second step, which needs the statement clear first.
    let id = "";
    const bank = (decision: string) => call(app, "POST", `/admin/documents/${id}/review`, other.headers, { decision, note: "n" });
    id = (await upload("bank_statement", "a2-key-n-00000014", 8)).json().documentId as string;
    expect((await bank("approved")).json().reason).toBe("not_opened");
    expect((await bank("clear")).json().reason).toBe("not_opened");
    expect((await call(app, "POST", `/admin/drivers/${driverId}/bank/review`, other.headers, { decision: "approved" })).json().reason).toBe("bank_details_missing");
    expect((await bank("rejected")).statusCode).toBe(200);
    expect(await statusOf(id)).toBe("rejected");
    expect((await upload("bank_statement", "a2-key-o-00000015", 9)).statusCode).toBe(201);
    expect((await app.inject({ method: "GET", url: `/api/v1/admin/documents/${id}/file`, headers: other.headers })).statusCode).toBe(200);
    expect((await bank("approved")).statusCode).toBe(200);
  });
});
