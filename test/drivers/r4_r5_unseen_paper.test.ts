/**
 * R4 (route 13), R5 (route 16) (owner 2026-12-24, PROOF-ORDER.md): staff approve a paper nobody saw. Red tests by L
 * (account 2, Fable 1), l_red_13_16_48_49 (its R7 part belongs to 3B's line), server main 2ae0a5f1.
 */
import { signup } from "../support/seed.js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
