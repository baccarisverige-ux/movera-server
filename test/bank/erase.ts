import type { Db } from "../../src/db/db.js";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";

/** The driver asked for the erase 31 days ago and the country's erase is switched on. */
export async function scheduleForErase(db: Db, driverId: string, now: Date): Promise<void> {
  await db.updateTable("drivers").set({ deletion_requested_at: new Date(now.getTime() - 31 * 86_400_000) }).where("driver_id", "=", driverId).execute();
  await db.deleteFrom("config_live").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
  await db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 99, document: JSON.stringify({ country: "SE", accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } }), published_at: now, published_by: null }).execute();
}
export async function eraseAccount(db: Db, driverId: string, now: Date): Promise<void> {
  await eraseDueAccounts(db, now);
  const row = await db.selectFrom("drivers").select("erased_at").where("driver_id", "=", driverId).executeTakeFirstOrThrow();
  if (row.erased_at === null) throw new Error("the driver was not erased");
}
