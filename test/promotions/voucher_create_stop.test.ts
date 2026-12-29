import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Sim, type Admin } from "../e2e/harness.js";
import { cacheLiveDocuments } from "../../src/config/service.js";

/**
 * contract.json#promotions.vouchers.createStopped (v0.18.343): until the voucher money rules are built (a senior right
 * or the second admin, a maximum per voucher, the admin's country scope, pause / end, the rider's country at redeem),
 * POST /admin/vouchers makes nothing: 409 conflict, reason vouchers_not_ready, for every admin, also with promotions on.
 */
let sim: Sim;
let owner: Admin;
let ops: Admin;
const db = () => sim.database.db;
const body = (code: string) => ({ code, country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", amountMinor: 5_000, maxUsesTotal: 1, budgetMinor: 5_000, startsLocal: "2026-10-01T00:00", endsLocal: "2026-12-31T00:00" });

beforeAll(async () => {
  sim = await Sim.start({});
  owner = await sim.owner();
  ops = await sim.admin("ops");
  await sql`INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by)
            VALUES ('country_rules', 'standard-SE', 1, ${JSON.stringify({ country: "SE", promotions: { enabled: true }, moveraCredit: { enabled: true } })}::jsonb, ${sim.clock.now}, NULL)
            ON CONFLICT (doc, zone_id) DO UPDATE SET document = config_live.document || excluded.document`.execute(db());
  cacheLiveDocuments(0);
});
afterAll(async () => {
  await sim.stop();
});

describe("voucher creation is stopped", () => {
  it.each([["super", () => owner], ["ops", () => ops]] as const)("%s: 409 vouchers_not_ready, no voucher is made", async (_name, who) => {
    const res = await who().post("/admin/vouchers", body(`STOP-${_name.toUpperCase()}`));
    expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([409, "vouchers_not_ready"]);
    expect((await sql<{ n: string }>`SELECT count(*) AS n FROM vouchers`.execute(db())).rows[0]!.n).toBe("0");
  });

  it("the list still answers", async () => {
    const res = await owner.get("/admin/vouchers");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
});
