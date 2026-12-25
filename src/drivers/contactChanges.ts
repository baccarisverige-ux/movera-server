import type { Executor, Trx } from "../db/db.js";
import "./bankDetailsStore.js";

/** contract.json#driverBankDetails.recentContactChange (v0.18.281, defaults.recentChangeHours): a driver's phone or e-mail that was replaced in the last 72 hours. */
const CONTACT_CHANGE_MS = 72 * 3_600_000;

/** auth/accountChange.ts: the contact that was replaced. A first e-mail replaces none. */
export async function noteContactChange(trx: Trx, driverId: string, what: "phone" | "email", old: string | null, now: Date): Promise<void> {
  if (old) await trx.insertInto("driver_contact_changes").values({ driver_id: driverId, what, old_value: old, changed_at: now }).execute();
}
export const contactChanges = (ex: Executor, driverId: string, now: Date) =>
  ex.selectFrom("driver_contact_changes").select(["what", "old_value", "changed_at"]).where("driver_id", "=", driverId).where("changed_at", ">", new Date(now.getTime() - CONTACT_CHANGE_MS)).orderBy("change_id").execute();
/** The card job: old contacts are kept only as long as they count. */
export async function forgetOldContacts(ex: Executor, now: Date): Promise<number> {
  return Number((await ex.deleteFrom("driver_contact_changes").where("changed_at", "<=", new Date(now.getTime() - CONTACT_CHANGE_MS)).executeTakeFirst()).numDeletedRows);
}
