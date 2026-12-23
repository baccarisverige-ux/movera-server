/**
 * L-ADMIN-CLI-CYCLE: src/drivers/owes.ts <-> src/admin/driversOwing.ts were in an import cycle, so the admin CLI
 * died at start with "Cannot access 'PAID_AFTER_PAYOUT' before initialization". The CLI must start in a fresh process.
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

describe("admin CLI starts in a fresh process", () => {
  it("loads src/admin/cli.ts without a TDZ error", () => {
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/admin/cli.ts", "--help"], { encoding: "utf8", timeout: 60_000 });
    const out = `${r.stdout}\n${r.stderr}`;
    expect(out).not.toMatch(/before initialization/);
    expect(out).not.toMatch(/ReferenceError/);
  }, 90_000);
});
