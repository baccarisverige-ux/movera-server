import { createSetupLink } from "../../src/admin/auth.js";
import type { Sim } from "../e2e/harness.js";

/** A fresh password setup link's token for an existing admin (as Team's "new password link" makes one). */
export async function createLink(sim: Sim, adminId: string): Promise<string> {
  const link = await createSetupLink({ db: sim.database.db, jwtSecret: "unused", panelUrl: "https://admin.example.test/live/", clock: () => sim.clock.now }, adminId, "e2e");
  return new URL(link.url).hash.replace("#token=", "");
}
