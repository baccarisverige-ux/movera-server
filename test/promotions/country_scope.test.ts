import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cacheLiveDocuments, forgetLiveDocuments } from "../../src/config/service.js";
import { PLACEHOLDER_CARD_ID } from "../../src/promotions/cards.js";
import { Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";

/**
 * Contract promotions.rolesNote, job TEN-PROMOTION-NO-COUNTRY-SCOPE: an admin makes, changes and reads only promotions of
 * countries he has a zone in, as for vouchers (promotions.vouchers.moneyRules.scope).
 */
let sim: Sim;
let owner: Admin;
let french: Admin;
let frenchOps: Admin;
let frenchFinance: Admin;
let oneZone: Admin;
let oneZoneFinance: Admin;
let rider: Rider;
const db = () => sim.database.db;
const OUT = { status: 403, reason: "zone_out_of_scope" };
const answer = (r: { status: number; body: Json }) => ({ status: r.status, reason: r.body?.["reason"] ?? null });
const input = (country: "SE" | "FR", o: Json = {}): Json => ({
  country, currency: country === "SE" ? "SEK" : "EUR", timeZone: country === "SE" ? "Europe/Stockholm" : "Europe/Paris",
  names: { sv: "Höst", en: "Autumn", fr: "Automne" }, texts: { sv: "20 % rabatt", en: "20 % off", fr: "20 % de remise" },
  audience: "picked", pickedRiderIds: [rider.id], percentOff: 20, capMinor: 5000, ridesPerRider: 2, budgetMinor: 100000,
  startsLocal: "2026-01-01T00:00", endsLocal: "2027-12-31T00:00", cardId: PLACEHOLDER_CARD_ID, ...o,
});
async function draft(country: "SE" | "FR", o: Json = {}): Promise<Json> {
  const made = await owner.post("/admin/promotions", input(country, o));
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body;
}
const row = async (p: Json) => (await sql<Json>`SELECT * FROM promotions WHERE promotion_id = ${p["promotionId"]}`.execute(db())).rows[0]!;
const path = (p: Json, rest = "") => `/admin/promotions/${p["promotionId"]}${rest}`;
const v = (p: Json) => ({ expectedVersion: p["version"] });
/** The call is refused like the voucher call of the same admin, and the promotion is the same row as before. */
async function refused(p: Json, call: () => Promise<{ status: number; body: Json }>) {
  const before = await row(p);
  expect(answer(await call())).toEqual(OUT);
  expect(await row(p)).toEqual(before);
}

beforeAll(async () => {
  sim = await Sim.start({});
  owner = await sim.owner();
  rider = await sim.rider(0);
  const zones = (await db().selectFrom("zones").select("zone_id").where("country", "=", "FR").execute()).map((z) => z.zone_id);
  french = await sim.admin("super", zones);
  frenchOps = await sim.admin("ops", zones);
  frenchFinance = await sim.admin("finance", zones);
  oneZone = await sim.admin("super", ["Z001"]);
  oneZoneFinance = await sim.admin("finance", ["Z001"]);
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

const voucher = (code: string): Json => ({ approvalAware: true, code, country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", amountMinor: 1000, maxUsesTotal: 3, budgetMinor: 3000, startsLocal: "2026-01-01T00:00", endsLocal: "2027-12-31T00:00" });

describe("an admin of France and a Swedish promotion", () => {
  it("control: his Swedish voucher is refused", async () => {
    expect(answer(await frenchFinance.post("/admin/vouchers", voucher("SCOPEFR1")))).toEqual(OUT);
  });
  it("N1 budget", async () => {
    const p = await draft("SE");
    await refused(p, () => french.put(path(p, "/budget"), { ...v(p), budgetMinor: 9_000_000 }));
  });
  it("N2 start, also when the promotion could not start anyway (nothing about it is told)", async () => {
    const p = await draft("SE");
    await refused(p, () => french.post(path(p, "/start"), v(p)));
    const noCard = await draft("SE", { cardId: null });
    await refused(noCard, () => french.post(path(noCard, "/start"), v(noCard)));
    await refused(p, () => french.post(path(p, "/start"), { expectedVersion: 99 }));
  });
  it("N3 edit", async () => {
    const p = await draft("SE");
    await refused(p, () => frenchOps.put(path(p), { ...v(p), promotion: input("SE", { percentOff: 100 }) }));
  });
  it("N4 create", async () => {
    const count = async () => Number((await sql<{ n: string }>`SELECT count(*) AS n FROM promotions`.execute(db())).rows[0]!.n);
    const before = await count();
    expect(answer(await frenchOps.post("/admin/promotions", input("SE")))).toEqual(OUT);
    expect(await count()).toBe(before);
  });
  it("N5 pause and end of a running one", async () => {
    const p = await draft("SE");
    const running = (await owner.post(path(p, "/start"), v(p))).body;
    expect(running["status"]).toBe("running");
    await refused(running, () => french.post(path(p, "/pause"), v(running)));
    await refused(running, () => french.post(path(p, "/end"), v(running)));
  });
  it("N6 reads: not in his list, its own reads are refused, its cost is left out", async () => {
    const swedish = await draft("SE");
    const own = await draft("FR");
    await sql`INSERT INTO promotion_holds (hold_id, source_type, source_id, rider_id, quote_id, currency, percent_off, cap_minor, amount_minor, state, expires_at, settled_at)
              SELECT 'hld_' || id, 'promotion', id, ${rider.id}, 'q_' || id, 'SEK', 20, 5000, 500, 'counted', ${sim.clock.now}, ${sim.clock.now} FROM unnest(${[swedish["promotionId"], own["promotionId"]]}::text[]) AS id`.execute(db());
    const ids = async (admin: Admin, query = "") => ((await admin.get(`/admin/promotions?limit=200${query}`)).body["promotions"] as Json[]);
    const his = await ids(french);
    expect(new Set(his.map((p) => p["country"]))).toEqual(new Set(["FR"]));
    expect(his.map((p) => p["promotionId"])).toContain(own["promotionId"]);
    expect(await ids(french, "&country=SE")).toEqual([]);
    for (const rest of ["", "/results", "/held-riders"]) {
      expect(answer(await french.get(path(swedish, rest))), rest).toEqual(OUT);
      expect((await french.get(path(own, rest))).status, rest).toBe(200);
      expect((await owner.get(path(swedish, rest))).status, rest).toBe(200);
    }
    const cost = async (admin: Admin) => ((await admin.get("/admin/promotions/cost?from=2026-01-01T00:00:00Z&to=2028-01-01T00:00:00Z")).body["rows"] as Json[]).map((r) => r["sourceId"]);
    expect(await cost(french)).toEqual([own["promotionId"]]);
    expect((await cost(owner)).sort()).toEqual([own["promotionId"], swedish["promotionId"]].sort());
  });
  it("N6 vouchers: the list and the cost hold only the codes of his countries; without a limit both hold all", async () => {
    const made = async (body: Json) => { const r = await owner.post("/admin/vouchers", body); expect(r.status, JSON.stringify(r.body)).toBe(201); return r.body["voucherId"] as string; };
    const swedish = await made(voucher("LISTSE1"));
    const own = await made({ ...voucher("LISTFR1"), country: "FR", currency: "EUR", timeZone: "Europe/Paris", amountMinor: 100, budgetMinor: 300 });
    for (const [id, currency, amount] of [[swedish, "SEK", 1000], [own, "EUR", 100]] as const) {
      await sql`INSERT INTO voucher_redemptions (redemption_id, voucher_id, rider_id, entry_id, currency, amount_minor, created_at) VALUES (${`vrd_${id}`}, ${id}, ${rider.id}, ${`ent_${id}`}, ${currency}, ${amount}, ${sim.clock.now})`.execute(db());
    }
    const list = async (admin: Admin, query = "") => ((await admin.get(`/admin/vouchers?limit=200${query}`)).body["items"] as Json[]).map((x) => x["voucherId"] as string);
    expect(await list(french)).toEqual([own]);
    expect(await list(french, "&country=SE")).toEqual([]);
    expect((await list(owner)).sort()).toEqual((await sql<{ id: string }>`SELECT voucher_id AS id FROM vouchers`.execute(db())).rows.map((r) => r.id).sort());
    expect(await list(oneZone)).toContain(swedish);
    expect(await list(oneZone)).not.toContain(own);
    const rows = async (admin: Admin) => (await admin.get("/admin/promotions/cost?from=2026-01-01T00:00:00Z&to=2028-01-01T00:00:00Z")).body["rows"] as Json[];
    const sum = (r: Json[], type: string) => r.filter((x) => x["sourceType"] === type).map((x) => x["cost"]["amountMinor"] as number).reduce((a, b) => a + b, 0);
    const his = await rows(french);
    expect([sum(his, "promotion"), sum(his, "voucher")]).toEqual([500, 100]); // his one French promotion and code
    const all = await rows(owner);
    expect([sum(all, "promotion"), sum(all, "voucher")]).toEqual([1000, 1100]);
  });
  it("N6 pages: his list is full pages of his own promotions, none is lost between them", async () => {
    for (let i = 0; i < 3; i++) { await draft("FR"); await draft("SE"); }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Json = (await french.get(`/admin/promotions?limit=2${cursor ? `&cursor=${cursor}` : ""}`)).body;
      cursor = page["nextCursor"] as string | null;
      if (cursor) expect((page["promotions"] as Json[]).length).toBe(2);
      seen.push(...(page["promotions"] as Json[]).map((p) => p["promotionId"] as string));
    } while (cursor);
    const all = (await sql<{ id: string }>`SELECT promotion_id AS id FROM promotions WHERE country = 'FR'`.execute(db())).rows.map((r) => r.id);
    expect(seen.sort()).toEqual(all.sort());
  });
  it("N10 no second approval exists for promotions: a start and a budget of his never wait, they are refused", async () => {
    const p = await draft("SE");
    await refused(p, () => french.put(path(p, "/budget"), { ...v(p), budgetMinor: 90_000_000 }));
    await refused(p, () => french.post(path(p, "/start"), v(p)));
    expect(await db().selectFrom("approvals").select("approval_id").execute()).toEqual([]);
  });
  it("N11 create for Sweden with French zones in the body", async () => {
    expect(answer(await frenchOps.post("/admin/promotions", input("SE", { zoneIds: ["FR-PC"] })))).toEqual(OUT);
  });
  it("N12 an edit cannot move a French promotion to Sweden, nor a Swedish one to France", async () => {
    const own = await draft("FR");
    await refused(own, () => frenchOps.put(path(own), { ...v(own), promotion: input("SE") }));
    const swedish = await draft("SE");
    await refused(swedish, () => frenchOps.put(path(swedish), { ...v(swedish), promotion: input("FR") }));
  });
  it("an id that does not exist answers as before", async () => {
    for (const call of [() => french.get("/admin/promotions/prm_none"), () => french.post("/admin/promotions/prm_none/pause", { expectedVersion: 1 })]) {
      expect(answer(await call())).toEqual({ status: 404, reason: "promotion_not_found" });
    }
  });
});

describe("who keeps what he could do", () => {
  const everything = (name: string, admin: () => Admin, country: "SE" | "FR") =>
    it(name, async () => {
      const made = await admin().post("/admin/promotions", input(country));
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      let p = made.body;
      const step = async (r: { status: number; body: Json }) => { expect(r.status, JSON.stringify(r.body)).toBe(200); p = r.body; };
      await step(await admin().put(path(p), { ...v(p), promotion: input(country, { percentOff: 30 }) }));
      await step(await admin().post(path(p, "/start"), v(p)));
      await step(await admin().put(path(p, "/budget"), { ...v(p), budgetMinor: 200000 }));
      await step(await admin().post(path(p, "/pause"), v(p)));
      await step(await admin().post(path(p, "/end"), v(p)));
      expect([p["status"], p["percentOff"], p["budget"]["amountMinor"]]).toEqual(["ended", 30, 200000]);
      expect((await admin().get(path(p, "/results"))).status).toBe(200);
    });
  everything("N7 the admin of France on a French promotion", () => french, "FR");
  everything("N8 an admin without a country limit, Sweden", () => owner, "SE");
  everything("N8 an admin without a country limit, France", () => owner, "FR");
  everything("N9 an admin of ONE Swedish zone on a Swedish promotion", () => oneZone, "SE");
  it("N9 beside it: vouchers let the finance admin of one Swedish zone act in all of Sweden, and not in France", async () => {
    expect((await oneZoneFinance.post("/admin/vouchers", voucher("SCOPEZ1"))).status).toBe(201);
    expect(answer(await oneZone.post("/admin/promotions", input("FR")))).toEqual(OUT);
  });
  it("the role is asked first, as before", async () => {
    const p = await draft("SE");
    expect(answer(await frenchOps.post(path(p, "/pause"), v(p)))).toEqual({ status: 403, reason: "promotion_role" });
  });
});
