import type { Db } from "../../src/db/db.js";

/**
 * v0.18.220 (contract.json#silentWhileOnline): a driver whose phone sends nothing for silentExcludeSeconds (35) is left
 * out of dispatch. Tests written before that rule place the drivers once and then move the clock by a minute or more
 * to watch the dispatch rounds; they are about the rounds, not about silence. This puts the stored positions back to
 * rows "from before the migration" (silent_after NULL), which keep the 120 s rule those tests were written under.
 * The silence rule itself is tested in test/drivers/silent_while_online_v0_18_220.test.ts.
 */
export async function keepOldSilenceRule(db: Db): Promise<void> {
  await db.updateTable("driver_locations").set({ silent_after: null }).where("silent_after", "is not", null).execute();
}
