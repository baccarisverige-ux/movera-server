import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cacheLiveDocuments, forgetLiveDocuments } from "../../src/config/service.js";
import { PLACEHOLDER_CARD_ID } from "../../src/promotions/cards.js";
import { Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";

/**
 * Job TEN-PROMOTION-COUNTRY-OTHER-WAYS (contract promotions.vouchers.secondApproval, riderGroups.inUse): a voucher request
 * that waits for a second admin, and the promotions named on a rider group, follow the admin's countries too.
 */
let sim: Sim;
let owner: Admin;
let asker: Admin; // finance, France
let french: Admin; // finance, France: the second admin
let swedish: Admin; // finance, Sweden
let everywhere: Admin; // finance, no limit
let swedishSuper: Admin;
let frenchSuper: Admin;
let rider: Rider;
let other: Rider;
const db = () => sim.database.db;
const OUT = { status: 403, reason: "zone_out_of_scope" };
const answer = (r: { status: number; body: Json }) => ({ status: r.status, reason: r.body?.["reason"] ?? null });
const big = (code: string, country: "SE" | "FR" = "FR"): Json => ({
  approvalAware: true, code, country, currency: country === "FR" ? "EUR" : "SEK", timeZone: country === "FR" ? "Europe/Paris" : "Europe/Stockholm",
  amountMinor: country === "FR" ? 1000 : 10_000, maxUsesTotal: 10, budgetMinor: country === "FR" ? 10_000 : 100_000, startsLocal: "2026-01-01T00:00", endsLocal: "2027-12-31T00:00",
});
async function waiting(code: string, by: Admin = asker, country: "SE" | "FR" = "FR"): Promise<string> {
  const r = await by.post("/admin/vouchers", big(code, country));
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  return r.body["approvalId"];
}
const list = async (admin: Admin, query = "") => {
  const r = await admin.get(`/admin/approvals?limit=100${query}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body["items"] as Json[]).map((a) => a["approvalId"] as string);
};
const stored = async (id: string) => (await sql<Json>`SELECT * FROM approvals WHERE approval_id = ${id}`.execute(db())).rows[0]!;
const reject = (admin: Admin, id: string) => admin.post(`/admin/approvals/${id}/reject`, { note: "no" });
const approve = (admin: Admin, id: string) => admin.post(`/admin/approvals/${id}/approve`, {});

beforeAll(async () => {
  sim = await Sim.start({});
  const zonesOf = async (country: string) => (await db().selectFrom("zones").select("zone_id").where("country", "=", country).execute()).map((z) => z.zone_id);
  const [se, fr] = [await zonesOf("SE"), await zonesOf("FR")];
  owner = await sim.owner();
  asker = await sim.admin("finance", fr);
  french = await sim.admin("finance", fr);
  swedish = await sim.admin("finance", se);
  everywhere = await sim.admin("finance");
  swedishSuper = await sim.admin("super", se);
  frenchSuper = await sim.admin("super", fr);
  rider = await sim.rider(0);
  other = await sim.rider(1);
  expect((await owner.get("/admin/promotions/cards")).status).toBe(200);
  for (const country of ["SE", "FR"]) {
    await sql`INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by)
              VALUES ('country_rules', ${`standard-${country}`}, 1, ${JSON.stringify({ country, promotions: { enabled: true }, moveraCredit: { enabled: true } })}::jsonb, ${sim.clock.now}, NULL)
              ON CONFLICT (doc, zone_id) DO UPDATE SET document = config_live.document || excluded.document`.execute(db());
  }
  cacheLiveDocuments(0);
  forgetLiveDocuments();
});
afterAll(async () => { await sim.stop(); });

describe("a French voucher request that waits for a second admin", () => {
  it("N1 an admin of Sweden does not see it, in any state, and no road reads it by id", async () => {
    const id = await waiting("N1FR");
    expect(await list(swedish)).not.toContain(id);
    expect(await list(swedish, "&status=pending_approval&targetType=config")).not.toContain(id);
    expect((await swedish.get(`/admin/approvals/${id}`)).status).toBe(404);
    expect((await reject(french, id)).status).toBe(200);
    expect(await list(swedish, "&status=rejected")).not.toContain(id);
    expect(answer(await reject(swedish, id))).toEqual(OUT); // not even that it is decided
  });
  it("N2 his reject is refused, the request still waits", async () => {
    const id = await waiting("N2FR");
    const before = await stored(id);
    expect(answer(await reject(swedish, id))).toEqual(OUT);
    expect(answer(await reject(swedishSuper, id))).toEqual(OUT);
    expect(await stored(id)).toEqual(before);
    expect(await list(french)).toContain(id);
  });
  it("N3 his approve is refused as before, nothing is made", async () => {
    const id = await waiting("N3FR");
    const before = await stored(id);
    expect(answer(await approve(swedish, id))).toEqual(OUT);
    expect(await stored(id)).toEqual(before);
    expect((await sql`SELECT 1 FROM vouchers WHERE code = 'N3FR'`.execute(db())).rows).toEqual([]);
  });
  it("N4 France's second admin and the admin of all countries see, approve and reject it", async () => {
    for (const [admin, name] of [[french, "A"], [everywhere, "B"]] as const) {
      const yes = await waiting(`N4Y${name}`);
      const no = await waiting(`N4N${name}`);
      expect(await list(admin)).toEqual(expect.arrayContaining([yes, no]));
      expect((await approve(admin, yes)).body["status"]).toBe("approved");
      expect((await reject(admin, no)).body["status"]).toBe("rejected");
      expect((await sql<{ code: string }>`SELECT code FROM vouchers WHERE code IN (${`N4Y${name}`}, ${`N4N${name}`})`.execute(db())).rows).toEqual([{ code: `N4Y${name}` }]);
    }
  });
  it("N4 Sweden's own request stays Sweden's: seen and decided there, not in France", async () => {
    const id = await waiting("N4SE", everywhere, "SE");
    expect(await list(swedish)).toContain(id);
    expect(await list(french)).not.toContain(id);
    expect(answer(await reject(french, id))).toEqual(OUT);
    expect((await reject(swedish, id)).status).toBe(200);
  });
  it("N5 the asker sees his own request and cannot decide it, as before; also after his countries changed", async () => {
    const id = await waiting("N5FR");
    expect(await list(asker)).toContain(id);
    for (const call of [approve, reject]) expect(answer(await call(asker, id))).toEqual({ status: 403, reason: "own_request" });
    await sql`UPDATE approvals SET requested_by = ${swedish.id} WHERE approval_id = ${id}`.execute(db());
    expect(await list(swedish)).toContain(id);
    for (const call of [approve, reject]) expect(answer(await call(swedish, id))).toEqual({ status: 403, reason: "own_request" });
  });
  it("pages: nothing is lost or short between them", async () => {
    for (let i = 0; i < 3; i++) { await waiting(`PGFR${i}`); await waiting(`PGSE${i}`, everywhere, "SE"); }
    const all = await list(french);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Json = (await french.get(`/admin/approvals?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)).body;
      cursor = page["nextCursor"] as string | null;
      if (cursor) expect((page["items"] as Json[]).length).toBe(2);
      seen.push(...(page["items"] as Json[]).map((a) => a["approvalId"] as string));
    } while (cursor);
    expect(seen).toEqual(all);
  });
  it("N8 a request stored before this rule: the same rule, its country read from the stored request", async () => {
    const id = "apr_old_voucher";
    await sql`INSERT INTO approvals (approval_id, action, target_type, target_id, payload, approve_permission, zone_id, requested_by, requested_at, expires_at)
              VALUES (${id}, 'money.voucher_create', 'config', 'N8FR', ${JSON.stringify({ ...big("N8FR"), _requester: { zones: ["*"], role: "finance", perms: ["finance.edit"] } })}::jsonb, 'finance.edit', NULL, ${asker.id},
                      ${sim.clock.now}, ${new Date(sim.clock.now.getTime() + 3_600_000)})`.execute(db());
    expect(await list(swedish)).not.toContain(id);
    expect(answer(await reject(swedish, id))).toEqual(OUT);
    expect(await list(french)).toContain(id);
    expect((await approve(french, id)).status).toBe(200);
  });
});

describe("N7 the promotions named on a rider group", () => {
  const promotion = async (country: "SE" | "FR", name: string, o: Json) => {
    const made = await owner.post("/admin/promotions", {
      country, currency: country === "SE" ? "SEK" : "EUR", timeZone: country === "SE" ? "Europe/Stockholm" : "Europe/Paris", names: { sv: name, en: name, fr: name }, texts: { sv: "a", en: "b", fr: "c" },
      percentOff: 20, capMinor: 5000, ridesPerRider: 2, budgetMinor: 100000, startsLocal: "2026-01-01T00:00", endsLocal: "2027-12-31T00:00", cardId: PLACEHOLDER_CARD_ID, ...o,
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const started = await owner.post(`/admin/promotions/${made.body["promotionId"]}/start`, { expectedVersion: made.body["version"] });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    return made.body["promotionId"] as string;
  };
  const names = (rows: unknown) => (rows as Json[]).map((r) => r["name"]).sort();
  const rest = (g: Json) => Object.fromEntries(Object.entries(g).filter(([k]) => k !== "usedBy" && k !== "heldByPromotions"));

  it("only those of his countries, in the list and on the page; the group's own figures are the same for everybody", async () => {
    const groupId = ((await owner.get("/admin/rider-groups")).body["items"] as Json[]).find((g) => g["builtIn"])!["groupId"] as string;
    await sql`INSERT INTO rider_group_members (group_id, rider_id, state, first_matched_at) VALUES (${groupId}, ${rider.id}, 'member', ${sim.clock.now}), (${groupId}, ${other.id}, 'member', ${sim.clock.now}) ON CONFLICT DO NOTHING`.execute(db());
    await sql`UPDATE rider_groups SET members = 2 WHERE group_id = ${groupId}`.execute(db());
    for (const [country, who] of [["FR", rider], ["SE", other]] as const) {
      const held = await promotion(country, `Holds ${country}`, { audience: "picked", pickedRiderIds: [who.id] });
      await promotion(country, `Uses ${country}`, { audience: "group", groupId });
      await sql`DELETE FROM promotion_rider_slots WHERE country = ${country}`.execute(db());
      await sql`INSERT INTO promotion_rider_slots (slot_id, country, rider_id, promotion_id) VALUES (${`slot_${country}`}, ${country}, ${who.id}, ${held})`.execute(db());
    }
    const read = async (admin: Admin) => {
      const one = (await admin.get(`/admin/rider-groups/${groupId}`)).body;
      const inList = ((await admin.get("/admin/rider-groups")).body["items"] as Json[]).find((g) => g["groupId"] === groupId)!;
      expect(names(inList["usedBy"])).toEqual(names(one["usedBy"]));
      return one;
    };
    const all = await read(owner);
    expect([names(all["usedBy"]), names(all["heldByPromotions"])]).toEqual([["Uses FR", "Uses SE"], ["Holds FR", "Holds SE"]]);
    for (const [admin, country] of [[swedishSuper, "SE"], [frenchSuper, "FR"]] as const) {
      const his = await read(admin);
      expect([names(his["usedBy"]), names(his["heldByPromotions"])]).toEqual([[`Uses ${country}`], [`Holds ${country}`]]);
      expect(rest(his)).toEqual(rest(all));
      expect(all["members"]).toBe(2);
    }
    const recount = await swedishSuper.post(`/admin/rider-groups/${groupId}/recount`, {});
    expect(names(recount.body["usedBy"])).toEqual(["Uses SE"]);
  });

  it("a Swedish group that only a French promotion uses: still locked, without the French name for Sweden's admin", async () => {
    const made = await owner.post("/admin/rider-groups", { name: "Locked", country: "SE", rules: [{ key: "rides", op: "gte", value: 1 }] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const groupId = made.body["groupId"] as string;
    await promotion("FR", "Secret FR", { audience: "group", groupId });
    const version = (await owner.get(`/admin/rider-groups/${groupId}`)).body["version"];
    const change = (admin: Admin) => admin.put(`/admin/rider-groups/${groupId}`, { expectedVersion: version, maxRiders: 10 });
    const his = await change(swedishSuper);
    expect(answer(his)).toEqual({ status: 409, reason: "group_in_use" });
    expect(JSON.stringify(his.body)).not.toContain("Secret");
    const full = await change(owner);
    expect([answer(full), full.body["details"]]).toEqual([{ status: 409, reason: "group_in_use" }, ["Secret FR"]]);
  });
});
