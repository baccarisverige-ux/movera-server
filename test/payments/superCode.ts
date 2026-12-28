import { expect } from "vitest";
import { base32Decode, totpCode, totpStep } from "../../src/admin/totp.js";
import type { Admin, Sim } from "../e2e/harness.js";

/** Sets up two-step sign-in for a harness admin; each call of the answer gives one of his recovery codes (the test clock stays). */
export async function enrolForCodes(sim: Sim, admin: Admin): Promise<() => string> {
  const start = await admin.post("/admin/auth/totp/enrol", { password: "a long e2e test password" });
  expect(start.status, JSON.stringify(start.body)).toBe(200);
  const done = await admin.post("/admin/auth/totp/enrol/confirm", { code: totpCode(base32Decode(String(start.body["secret"])), totpStep(sim.clock.now)) });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  const codes = [...(done.body["recoveryCodes"] as string[])];
  return () => codes.shift()!;
}
