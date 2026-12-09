import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { badgeInput } from "../../src/pricing/categoryBadge.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, signIn, testWorld } from "../support/world.js";

/** v0.18.208 (contract.json#categoryBadge, JOB1-STEPS-S1 S-2): categories.badge, PUT /admin/categories/{id}/badge, served per zone switch. */
const fixture = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/category_badge.json`, "utf8"));
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));

let database: TestDatabase;
let app: FastifyInstance;
let admin: { headers: Record<string, string>; adminId?: string };
let rider: Record<string, string>;
const clock = { now: new Date("2026-12-09T12:00:00Z") };

async function setServe(serve: boolean | null) {
  const row = await database.db.selectFrom("config_live").select(["document", "version"]).where("doc", "=", "pricing").where("zone_id", "=", "Z001").executeTakeFirst();
  const document = { ...((row?.document as Record<string, unknown>) ?? sample("pricing_document")) };
  if (serve === null) delete document["categoryBadge"];
  else document["categoryBadge"] = { serve };
  const live = { doc: "pricing" as const, zone_id: "Z001", version: (row?.version ?? 0) + 1, document: JSON.stringify(document), published_at: clock.now, published_by: null };
  await database.db.insertInto("config_live").values(live).onConflict((c) => c.columns(["doc", "zone_id"]).doUpdateSet(live)).execute();
}
async function riderCategories(): Promise<Array<Record<string, unknown>>> {
  const res = await call(app, "GET", "/rider/config?zoneId=Z001", rider);
  expect(res.statusCode).toBe(200);
  const config = res.json();
  return (config.document ?? config).catalog.categories;
}
const putBadge = (id: string, body: unknown) => call(app, "PUT", `/admin/categories/${id}/badge`, admin.headers, body);
const getCategory = async (id: string) => (await call(app, "GET", "/admin/categories", admin.headers)).json().categories.find((c: { id: string }) => c.id === id);

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  const exists = await database.db.selectFrom("config_live").select("version").where("doc", "=", "rider_app_config").where("zone_id", "=", "Z001").executeTakeFirst();
  if (!exists) await database.db.insertInto("config_live").values({ doc: "rider_app_config", zone_id: "Z001", version: 1, document: JSON.stringify(sample("rider_app_config")), published_at: clock.now, published_by: null }).execute();
  admin = await adminSession(app, database.db, "super", { now: clock.now });
  rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("badgeInput unit (fixtures/category_badge.json)", () => {
  it("hex cases: mixed case accepted and stored upper-case; #FFF, names, no # refused", () => {
    for (const c of fixture.hex) {
      const out = badgeInput({ on: true, always: true, preset: "new", colour: c.in });
      if (c.ok) expect(out.badge?.colour).toBe(c.stored);
      else expect(out.reason).toBe("invalid_colour");
    }
  });
  it("input cases give the fixture's reason", () => {
    for (const c of fixture.inputs) expect([c.name, badgeInput(c.body).reason ?? null]).toEqual([c.name, c.reason]);
  });
});

describe("PUT /admin/categories/{id}/badge", () => {
  it("put_badge_then_admin_get_returns_it", async () => {
    const res = await putBadge("comfort", { on: true, always: false, text: { sv: " Bäst pris ", en: "Best price", fr: "Meilleur prix" }, colour: "#16803d" });
    expect(res.statusCode).toBe(200);
    const want = { on: true, always: false, text: { sv: "Bäst pris", en: "Best price", fr: "Meilleur prix" }, colour: "#16803D" };
    expect(res.json().badge).toEqual(want);
    expect((await getCategory("comfort")).badge).toEqual(want);
  });
  it("seeds: economy RECOMMENDED always black #111111, priority FASTER not always #2563EB, others none", async () => {
    expect((await getCategory("economy")).badge).toEqual({ on: true, always: true, preset: "recommended", text: { sv: "Rekommenderad", en: "Recommended", fr: "Recommandé" }, colour: "#111111" });
    expect((await getCategory("priority")).badge).toEqual({ on: true, always: false, preset: "faster", text: { sv: "Snabbare", en: "Faster", fr: "Plus rapide" }, colour: "#2563EB" });
    expect((await getCategory("xl")).badge).toBeUndefined();
  });
  it("preset_fills_three_languages", async () => {
    const res = await putBadge("electric", { on: true, always: false, preset: "eco", colour: "#16803D" });
    expect(res.statusCode).toBe(200);
    expect(res.json().badge.text).toEqual({ sv: "Miljövänlig", en: "Eco", fr: "Écologique" });
  });
  it("off_keeps_text_and_colour", async () => {
    await putBadge("pet", { on: true, always: false, text: { sv: "Ny", en: "New", fr: "Nouveau" }, colour: "#6D28D9" });
    const res = await putBadge("pet", { on: false, always: false, text: { sv: "Ny", en: "New", fr: "Nouveau" }, colour: "#6D28D9" });
    expect(res.json().badge).toEqual({ on: false, always: false, text: { sv: "Ny", en: "New", fr: "Nouveau" }, colour: "#6D28D9" });
  });
  it("invalid_hex_400_invalid_colour", async () => {
    for (const colour of ["#FFF", "red", "#12345G"]) {
      const res = await putBadge("xl", { on: true, always: false, preset: "new", colour });
      expect([colour, res.statusCode, res.json().reason]).toEqual([colour, 400, "invalid_colour"]);
    }
  });
  it("text_25_chars_400", async () => {
    const res = await putBadge("xl", { on: true, always: false, text: { sv: "A".repeat(25), en: "B", fr: "C" }, colour: "#2563EB" });
    expect([res.statusCode, res.json().reason]).toEqual([400, "invalid_badge_text"]);
  });
  it("unknown category 404", async () => {
    expect((await putBadge("nope_cat", { on: true, always: false, preset: "new", colour: "#2563EB" })).statusCode).toBe(404);
  });
  it("free_text_audit_has_author_and_freeText_true", async () => {
    await putBadge("premium", { on: true, always: true, preset: "popular", colour: "#111111" });
    await putBadge("premium", { on: true, always: true, preset: "popular", text: { sv: "Populärast", en: "Most popular", fr: "Le plus populaire" }, colour: "#111111" });
    const rows = await database.db.selectFrom("admin_audit").selectAll().where("action", "=", "category.badge.edit").where("target_id", "=", "premium").orderBy("at").execute();
    expect(rows).toHaveLength(2);
    const [first, second] = rows.map((r) => r.detail as { freeText: boolean; before: unknown; after: { text: { en: string } } });
    expect(first!.freeText).toBe(false);
    expect(first!.before).toBeNull();
    expect(second!.freeText).toBe(true);
    expect(second!.after.text.en).toBe("Most popular");
    expect(rows[1]!.admin_id).toBeTruthy();
  });
  it("category_put_without_badge_keeps_badge (old Manage categories save)", async () => {
    const before = await getCategory("economy");
    const res = await call(app, "PUT", "/admin/categories/economy", admin.headers, { label: before.label, line: before.line, seats: before.seats });
    expect(res.statusCode).toBe(200);
    expect(res.json().badge).toEqual(before.badge);
    expect((await getCategory("economy")).badge).toEqual(before.badge);
  });
});

describe("GET /rider/config badge (pricing.category.badge.serve)", () => {
  it("rider_config_has_no_badge_when_switch_off (absent = default off, and false)", async () => {
    await setServe(null);
    expect((await riderCategories()).some((c) => "badge" in c)).toBe(false);
    await setServe(false);
    expect((await riderCategories()).some((c) => "badge" in c)).toBe(false);
  });
  it("rider_config_carries_badge_when_switch_on", async () => {
    await setServe(true);
    const cats = await riderCategories();
    const economy = cats.find((c) => c["id"] === "economy");
    expect(economy?.["badge"]).toEqual((await getCategory("economy")).badge);
    const xl = cats.find((c) => c["id"] === "xl");
    if (xl) expect("badge" in xl).toBe(false);
  });
  it("serve_on_badge_off_sends_on_false", async () => {
    await setServe(true);
    await putBadge("economy", { on: false, always: true, preset: "recommended", colour: "#111111" });
    const economy = (await riderCategories()).find((c) => c["id"] === "economy");
    expect((economy?.["badge"] as { on: boolean }).on).toBe(false);
  });
});

describe("admin setting pricing.category.badge.serve", () => {
  it("saves through the zone pricing document; a non-boolean is refused", async () => {
    const draft = (await call(app, "GET", "/admin/config/pricing?zoneId=Z001", admin.headers)).json();
    const bad = await call(app, "PUT", "/admin/config/pricing", admin.headers, { expectedVersion: draft.version, zoneId: "Z001", document: { ...draft.document, categoryBadge: { serve: "yes" } } });
    expect(bad.statusCode).toBe(400);
    const good = await call(app, "PUT", "/admin/config/pricing", admin.headers, { expectedVersion: draft.version, zoneId: "Z001", document: { ...draft.document, categoryBadge: { serve: true } } });
    expect(good.statusCode).toBe(200);
    expect(good.json().document.categoryBadge).toEqual({ serve: true });
  });
});
