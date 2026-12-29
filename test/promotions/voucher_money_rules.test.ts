import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Sim, type Admin, type Rider } from "../e2e/harness.js";
import { cacheLiveDocuments } from "../../src/config/service.js";

/**
 * Owner 2026-12-29 (fault 3 "Finance admin, max 500 kr"; contract.json#promotions.vouchers.moneyRules): a voucher is
 * made only by a finance admin (finance.edit) inside their own country, at most 500 kr per rider; one whose budget is
 * above 200 kr waits for a second finance admin. A finance admin pauses, restarts or ends it. Only a rider of the
 * voucher's country can redeem it.
 */
let sim: Sim;
let owner: Admin;
let ops: Admin;
let finance: Admin;
let financeFr: Admin;
let financeTwo: Admin;
let rider: Rider;
let riderFr: Rider;
const db = () => sim.database.db;
const body = (code: string, o: Record<string, unknown> = {}) => ({ approvalAware: true, code, country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", amountMinor: 5_000, maxUsesTotal: 3, budgetMinor: 15_000, startsLocal: "2026-01-01T00:00", endsLocal: "2027-12-31T00:00", ...o });
const vouchers = async () => (await sql<{ code: string; status: string }>`SELECT code, status FROM vouchers ORDER BY code`.execute(db())).rows;
const wallet = async (riderId: string) => Number((await sql<{ b: string }>`SELECT coalesce(sum(balance_minor), 0) AS b FROM rider_wallets WHERE rider_id = ${riderId} AND currency = 'SEK'`.execute(db())).rows[0]!.b);

beforeAll(async () => {
  sim = await Sim.start({});
  owner = await sim.owner();
  ops = await sim.admin("ops");
  finance = await sim.admin("finance", ["Z001"]);
  financeTwo = await sim.admin("finance");
  financeFr = await sim.admin("finance", ["FR-PC"]);
  rider = await sim.rider(0);
  riderFr = await sim.rider(1);
  await sql`UPDATE riders SET last_seen_zone_id = 'Z001' WHERE rider_id = ${rider.id}`.execute(db());
  await sql`UPDATE riders SET last_seen_zone_id = 'FR-PC' WHERE rider_id = ${riderFr.id}`.execute(db());
  await sql`INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by)
            VALUES ('country_rules', 'standard-SE', 1, ${JSON.stringify({ country: "SE", promotions: { enabled: true }, moveraCredit: { enabled: true } })}::jsonb, ${sim.clock.now}, NULL)
            ON CONFLICT (doc, zone_id) DO UPDATE SET document = config_live.document || excluded.document`.execute(db());
  cacheLiveDocuments(0);
});
afterAll(async () => {
  await sim.stop();
});

describe("voucher money rules", () => {
  it("only a finance admin, only in their own country, at most 500 kr per rider", async () => {
    const byOps = await ops.post("/admin/vouchers", body("OPS-1"));
    expect([byOps.status, byOps.body["reason"]], JSON.stringify(byOps.body)).toEqual([403, "missing_permission"]);
    const otherCountry = await financeFr.post("/admin/vouchers", body("FR-ADMIN-1"));
    expect([otherCountry.status, otherCountry.body["reason"]], JSON.stringify(otherCountry.body)).toEqual([403, "zone_out_of_scope"]);
    const tooLarge = await finance.post("/admin/vouchers", body("BIG-1", { amountMinor: 50_100, budgetMinor: 50_100, maxUsesTotal: 1 }));
    expect([tooLarge.status, tooLarge.body["reason"]], JSON.stringify(tooLarge.body)).toEqual([400, "voucher_too_large"]);
    expect(await vouchers()).toEqual([]);
  });

  it("a budget up to 200 kr runs at once; above 200 kr it waits for a second finance admin", async () => {
    const small = await finance.post("/admin/vouchers", body("SMALL-150"));
    expect(small.status, JSON.stringify(small.body)).toBe(201);
    const old = await finance.post("/admin/vouchers", { ...body("BIG-300", { maxUsesTotal: 6, budgetMinor: 30_000 }), approvalAware: undefined });
    expect([old.status, old.body["reason"]]).toEqual([409, "admin_update_required"]);
    const big = await finance.post("/admin/vouchers", body("BIG-300", { maxUsesTotal: 6, budgetMinor: 30_000 }));
    expect([big.status, big.body["status"]], JSON.stringify(big.body)).toEqual([202, "pending_approval"]);
    expect((await vouchers()).map((v) => v.code)).toEqual(["SMALL-150"]);
    const own = await finance.post(`/admin/approvals/${big.body["approvalId"]}/approve`, {});
    expect([own.status, own.body["reason"]]).toEqual([403, "own_request"]);
    const byOpsApprove = await ops.post(`/admin/approvals/${big.body["approvalId"]}/approve`, {});
    expect(byOpsApprove.status).toBe(403);
    const ok = await financeTwo.post(`/admin/approvals/${big.body["approvalId"]}/approve`, {});
    expect([ok.status, ok.body["status"]], JSON.stringify(ok.body)).toEqual([200, "approved"]);
    expect(await vouchers()).toEqual([{ code: "BIG-300", status: "running" }, { code: "SMALL-150", status: "running" }]);
  });

  it("a finance admin pauses, resumes and ends a voucher; a paused or ended one gives nothing", async () => {
    const made = await finance.post("/admin/vouchers", body("PAUSE-ME"));
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const id = made.body["voucherId"] as string;
    const byOps = await ops.post(`/admin/vouchers/${id}/pause`, { expectedVersion: 1 });
    expect(byOps.status).toBe(403);
    const byFr = await financeFr.post(`/admin/vouchers/${id}/pause`, { expectedVersion: 1 });
    expect([byFr.status, byFr.body["reason"]]).toEqual([403, "zone_out_of_scope"]);
    const paused = await finance.post(`/admin/vouchers/${id}/pause`, { expectedVersion: 1 });
    expect([paused.status, paused.body["status"]], JSON.stringify(paused.body)).toEqual([200, "paused"]);
    const refused = await rider.post("/rider/vouchers/redeem", { code: "PAUSE-ME" });
    expect([refused.status, refused.body["reason"]]).toEqual([400, "voucher_invalid"]);
    const stale = await finance.post(`/admin/vouchers/${id}/resume`, { expectedVersion: 1 });
    expect(stale.status).toBe(409);
    const running = await finance.post(`/admin/vouchers/${id}/resume`, { expectedVersion: 2 });
    expect(running.body["status"], JSON.stringify(running.body)).toBe("running");
    const ended = await owner.post(`/admin/vouchers/${id}/end`, { expectedVersion: 3, reason: "campaign over" });
    expect(ended.body["status"], JSON.stringify(ended.body)).toBe("ended");
    const gone = await rider.post("/rider/vouchers/redeem", { code: "PAUSE-ME" });
    expect([gone.status, gone.body["reason"]]).toEqual([409, "voucher_expired"]);
    const after = await finance.post(`/admin/vouchers/${id}/resume`, { expectedVersion: 4 });
    expect([after.status, after.body["reason"]]).toEqual([409, "voucher_ended"]);
  });

  it("only a rider of the voucher's country can redeem it", async () => {
    const before = await wallet(riderFr.id);
    const fr = await riderFr.post("/rider/vouchers/redeem", { code: "SMALL-150" });
    expect([fr.status, fr.body["reason"]], JSON.stringify(fr.body)).toEqual([400, "voucher_invalid"]);
    expect(await wallet(riderFr.id)).toBe(before);
    const se = await rider.post("/rider/vouchers/redeem", { code: "SMALL-150" });
    expect(se.status, JSON.stringify(se.body)).toBe(200);
  });
});
