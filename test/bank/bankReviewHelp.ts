import type { Db } from "../../src/db/db.js";
import { newId } from "../../src/ids.js";
import type { Admin, Driver, Json, Sim } from "../e2e/harness.js";

/** A small real PNG header with `fill` after it: another number is another file. */
export const png = (fill: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, fill)]);

/** The driver sends a bank statement from Documents. */
export async function sendStatement(sim: Sim, driver: Driver, fill = 1, fields: Record<string, string> = {}): Promise<Json> {
  const boundary = "----movera-bank-boundary";
  const parts = Object.entries({ type: "bank_statement", ...fields }).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="statement.png"\r\nContent-Type: image/png\r\n\r\n`), png(fill), Buffer.from(`\r\n--${boundary}--\r\n`));
  const res = await sim.app.inject({ method: "POST", url: "/api/v1/driver/documents", headers: { authorization: `Bearer ${driver.session.accessToken}`, "content-type": `multipart/form-data; boundary=${boundary}`, "idempotency-key": newId("evt") }, payload: Buffer.concat(parts) });
  if (res.statusCode !== 201) throw new Error(`upload ${res.statusCode} ${res.body}`);
  return res.json() as Json;
}

export type Window = { state: string; statement: { documentId: string; status: string; version: number } | null; bank: Json | null; decision?: Json };
export const openWindow = async (staff: Admin, driverId: string) => (await staff.get(`/admin/drivers/${driverId}/bank-details/review`)).body as unknown as Window;
/** What the page sends for the bank and the statement it shows. */
export const seenIn = (w: Window): Json => ({ documentId: w.statement?.documentId, documentVersion: w.statement?.version, bankId: w.bank?.["bankId"] });
/** The staff member opens the statement's file, as the admin page does before Mark clear or Approve (v0.18.297 approveAfterOpening). */
export async function openStatement(staff: Admin, documentId: string): Promise<number> {
  const res = await fetch(`${staff.sim.base}/admin/documents/${documentId}/file`, { headers: { authorization: `Bearer ${staff.token}` } });
  await res.arrayBuffer();
  return res.status;
}
/** Mark clear or reject the bank statement alone, after opening its file as the admin page does. */
export async function markStatement(staff: Admin, documentId: string, decision: string, note?: string) {
  await openStatement(staff, documentId);
  return markUnopened(staff, documentId, decision, note);
}
/** The same call without opening the file first (an older page, or a page that skipped it). */
export const markUnopened = (staff: Admin, documentId: string, decision: string, note?: string) => staff.post(`/admin/documents/${documentId}/review`, { decision, ...(note ? { note } : {}) });
export async function decide(staff: Admin, driverId: string, decision: string, note?: string) {
  return staff.post(`/admin/drivers/${driverId}/bank/review`, { decision, ...seenIn(await openWindow(staff, driverId)), ...(note ? { note } : {}) });
}

/** The driver's whole bank approved, straight in the tables: made-up sealed bytes, a statement that is there and clear, one decision. */
export async function bankApproved(db: Db, driverId: string, now: Date): Promise<{ bankId: string; documentId: string }> {
  await db.deleteFrom("driver_bank_reviews").where("driver_id", "=", driverId).execute();
  await db.deleteFrom("driver_bank_details").where("driver_id", "=", driverId).execute();
  const sealed = { key_id: "b-test", iv: Buffer.alloc(12), tag: Buffer.alloc(16), ciphertext: Buffer.alloc(8) };
  const values = { driver_id: driverId, kind: "se" as const, country: "SE", last4: "0003", bank_name: null, changed_at: now, ...sealed };
  const { history_id } = await db.insertInto("driver_bank_details_history").values(values).returning("history_id").executeTakeFirstOrThrow();
  const bankId = newId("bnk", now.getTime());
  await db.insertInto("driver_bank_details").values({ ...values, history_id, bank_id: bankId, saved_at: now }).execute();
  const file = { file_name: "statement.png", media_type: "image/png", file_size: 10, uploaded_at: now, status: "approved" as const, updated_at: now };
  const doc = await db
    .insertInto("documents")
    .values({ document_id: newId("doc", now.getTime()), driver_id: driverId, owner_kind: "driver", owner_id: driverId, type: "bank_statement", created_at: now, ...file })
    .onConflict((c) => c.columns(["owner_kind", "owner_id", "type"]).doUpdateSet(file))
    .returning("document_id")
    .executeTakeFirstOrThrow();
  await db.deleteFrom("document_renewals").where("document_id", "=", doc.document_id).execute();
  await db.insertInto("driver_bank_reviews").values({ driver_id: driverId, bank_id: bankId, document_id: doc.document_id, file_at: now, decision: "approved", note: null, decided_by: "test", decided_at: now }).execute();
  return { bankId, documentId: doc.document_id };
}

/**
 * v0.18.343 (driverBankDetails.approvedBank.stripeZone): a typed bank that nobody has approved yet (bankApproved without its
 * decision). Without any typed bank, an active Connect account in a zone on Stripe's form is paid by the card job.
 */
export async function bankNotApproved(db: Db, driverId: string, now: Date): Promise<{ bankId: string; documentId: string }> {
  const made = await bankApproved(db, driverId, now);
  await db.deleteFrom("driver_bank_reviews").where("driver_id", "=", driverId).execute();
  return made;
}
