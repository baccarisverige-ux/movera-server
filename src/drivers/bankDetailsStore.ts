import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { sql, type ColumnType } from "kysely";
import type { Db, Executor, Trx } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { newId } from "../ids.js";

/**
 * contract.json#driverBankDetails.store / .key (v0.18.281): the two tables of typed bank details. The numbers and the
 * holder's name are sealed with AES-256-GCM under a key of the server's environment; every row names its key, so a key can
 * be changed: the first key seals, the others still open, and the card job seals old rows again (reencryptBankDetails).
 * The driver's id is bound into the seal, so a row copied to another driver does not open. Never driver_payout_accounts.
 */
type At = ColumnType<Date, Date, Date>;
type Sealed = { key_id: string; iv: Buffer; tag: Buffer; ciphertext: Buffer };
type Columns = Sealed & { driver_id: string; kind: "se" | "iban"; country: string; last4: string; bank_name: string | null; changed_at: At };
declare module "../db/schema.js" {
  interface Database {
    driver_bank_details: Columns & { history_id: string; bank_id: string; saved_at: At };
    driver_bank_details_history: Columns & { history_id: ColumnType<string, never, never> };
    driver_contact_changes: { change_id: ColumnType<string, never, never>; driver_id: string; what: "phone" | "email"; old_value: string; changed_at: At };
  }
}
export type BankSecret = { holderName: string } & ({ kind: "se"; se: { clearingNumber: string; accountNumber: string } } | { kind: "iban"; iban: { iban: string; bic?: string } });
export type BankClear = { country: string; last4: string; bankName: string | null };

export type BankKeys = { seal: readonly [{ keyId: string; key: Buffer }, ...{ keyId: string; key: Buffer }[]]; hash: Buffer };
const key32 = (value: string) => {
  const key = Buffer.from(value, "base64");
  if (key.length !== 32) throw new Error("A bank details key must be 32 bytes, base64");
  return key;
};
/** BANK_DETAILS_KEYS (comma-separated, the newest first) and BANK_DETAILS_HASH_KEY; null unless both are set. */
export function bankKeysFrom(env: { BANK_DETAILS_KEYS?: string | undefined; BANK_DETAILS_HASH_KEY?: string | undefined }): BankKeys | null {
  if (!env.BANK_DETAILS_KEYS || !env.BANK_DETAILS_HASH_KEY) return null;
  const [first, ...rest] = env.BANK_DETAILS_KEYS.split(",").map((value) => {
    const key = key32(value.trim());
    return { keyId: `b-${createHash("sha256").update(key).digest("hex").slice(0, 12)}`, key };
  });
  return { seal: [first!, ...rest], hash: key32(env.BANK_DETAILS_HASH_KEY) };
}
let keys: BankKeys | null = null;
/** app.ts, at start (null = no bank can be saved or revealed). */
export const setBankKeys = (next: BankKeys | null): void => void (keys = next);
export const bankKeys = (): BankKeys | null => keys;
export const bankStorageUnavailable = () => new ApiError("unavailable", "Bank details cannot be stored or read now.", { reason: "bank_storage_unavailable" });

function seal(driverId: string, secret: BankSecret): Sealed {
  if (keys === null) throw bankStorageUnavailable();
  const { keyId, key } = keys.seal[0];
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(driverId));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(secret), "utf8"), cipher.final()]);
  return { key_id: keyId, iv, tag: cipher.getAuthTag(), ciphertext };
}
/** The details of a row, or null when its key is not here or the row does not open. */
export function openBank(row: Sealed & { driver_id: string }): BankSecret | null {
  const found = keys?.seal.find((k) => k.keyId === row.key_id);
  if (!found) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", found.key, row.iv).setAAD(Buffer.from(row.driver_id)).setAuthTag(row.tag);
    return JSON.parse(Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString("utf8")) as BankSecret;
  } catch {
    return null;
  }
}

export const currentBank = (ex: Executor, driverId: string) => ex.selectFrom("driver_bank_details").selectAll().where("driver_id", "=", driverId).executeTakeFirst();

/** A new bank: its history row, and the row that counts now. */
export async function storeBank(trx: Trx, driverId: string, secret: BankSecret, clear: BankClear, now: Date): Promise<string> {
  const values = { driver_id: driverId, kind: secret.kind, country: clear.country, last4: clear.last4, bank_name: clear.bankName, changed_at: now, ...seal(driverId, secret) };
  const { history_id } = await trx.insertInto("driver_bank_details_history").values(values).returning("history_id").executeTakeFirstOrThrow();
  const bankId = newId("bnk", now.getTime());
  await trx.insertInto("driver_bank_details").values({ ...values, history_id, bank_id: bankId, saved_at: now }).onConflict((oc) => oc.column("driver_id").doUpdateSet({ ...values, history_id, bank_id: bankId, saved_at: now })).execute();
  return history_id;
}
/** The same bank with another holder name or BIC: the newest text replaces the stored one; no change of the bank for the pause, a new one to approve. */
export async function restateBank(trx: Trx, driverId: string, historyId: string, secret: BankSecret, now: Date): Promise<void> {
  const sealed = seal(driverId, secret);
  await trx.updateTable("driver_bank_details_history").set(sealed).where("history_id", "=", historyId).execute();
  await trx.updateTable("driver_bank_details").set({ ...sealed, bank_id: newId("bnk", now.getTime()), saved_at: now }).where("driver_id", "=", driverId).execute();
}

/** Rows sealed with an older key are sealed with the newest one, up to 100 per table; returns how many. A row that does not open is left. */
export async function reencryptBankDetails(db: Db): Promise<number> {
  if (keys === null) return 0;
  const older = keys.seal.slice(1);
  if (older.length === 0) return 0;
  let done = 0;
  for (const table of ["driver_bank_details", "driver_bank_details_history"] as const) {
    const rows = await db.selectFrom(table).select(["history_id", "driver_id", "key_id", "iv", "tag", "ciphertext"]).where("key_id", "in", older.map((k) => k.keyId)).orderBy("history_id").limit(100).execute();
    for (const row of rows) {
      const secret = openBank(row);
      if (secret === null) continue;
      // Only the row as it was read: a save in between has already sealed it with the newest key.
      const out = await db.updateTable(table).set(seal(row.driver_id, secret)).where("history_id", "=", row.history_id).where("key_id", "=", row.key_id).where("iv", "=", row.iv).executeTakeFirst();
      done += Number(out.numUpdatedRows);
    }
  }
  return done;
}

/** The driver's account erase (accounts/deletion.ts): the decisions, numbers, holder names, history and old contacts, with the refused bank save notices written to them (no other notice: the address may be another person's now). */
export const BANK_DETAILS_ERASE_SQL = (driverId: string) => [
  ["driver_bank_reviews", sql`DELETE FROM driver_bank_reviews WHERE driver_id = ${driverId}`],
  ["driver_bank_details", sql`DELETE FROM driver_bank_details WHERE driver_id = ${driverId}`],
  ["driver_bank_details_history", sql`DELETE FROM driver_bank_details_history WHERE driver_id = ${driverId}`],
  ["outbound_notices_old_contacts", sql`DELETE FROM outbound_notices WHERE kind = 'bank_save_refused' AND to_address IN (SELECT old_value FROM driver_contact_changes WHERE driver_id = ${driverId})`],
  ["driver_contact_changes", sql`DELETE FROM driver_contact_changes WHERE driver_id = ${driverId}`],
] as const;
