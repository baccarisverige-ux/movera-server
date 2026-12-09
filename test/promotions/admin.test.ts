import { readFileSync } from "node:fs";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { commandPromotion, createPromotion, setBudget } from "../../src/promotions/admin.js";
import { createVoucher } from "../../src/promotions/vouchers.js";
import { NOW, SUPER, promoInput } from "./fixtures/world.js";

/** v0.18.213 draft: admin saves (roles, audit, vouchers, designs) and migration 0166. */
let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.drop();
});

const MARKETING = { subjectId: "adm_marketing", role: "content", perms: ["riders.promotions"] };
const SENIOR = { subjectId: "adm_senior", role: "ops", perms: ["riders.promotions", "riders.promotions.start"] };

describe("promotions admin", () => {
  it("marketing_cannot_start, audit_on_start_pause_budget", async () => {
    const p = await database.db.transaction().execute((trx) => createPromotion(trx, MARKETING, promoInput({ audience: "picked", pickedRiderIds: ["rdr_1"] }), NOW));
    expect(p.status).toBe("draft");
    expect([p.band_colour, p.tag_colour]).toEqual(["#000000", "#2563EB"]);
    await expect(database.db.transaction().execute((trx) => commandPromotion(trx, MARKETING, p.promotion_id, "start", p.version, NOW))).rejects.toMatchObject({ code: "forbidden", options: { reason: "promotion_role" } });
    await expect(database.db.transaction().execute((trx) => createPromotion(trx, MARKETING, promoInput({ audience: "everyone" }), NOW))).rejects.toMatchObject({ code: "forbidden" });
    await expect(database.db.transaction().execute((trx) => createPromotion(trx, MARKETING, promoInput({ audience: "picked", pickedRiderIds: ["rdr_1"], tagColour: "#FF0000" }), NOW))).rejects.toMatchObject({ code: "forbidden" });
    const started = await database.db.transaction().execute((trx) => commandPromotion(trx, SENIOR, p.promotion_id, "start", p.version, NOW));
    const paused = await database.db.transaction().execute((trx) => commandPromotion(trx, SENIOR, p.promotion_id, "pause", started.version, NOW));
    expect([started.status, paused.status, paused.paused_reason]).toEqual(["running", "paused", "admin"]);
    await database.db.transaction().execute((trx) => setBudget(trx, SENIOR, p.promotion_id, 250000, paused.version, NOW));
    await expect(database.db.transaction().execute((trx) => setBudget(trx, SENIOR, p.promotion_id, 1, paused.version, NOW))).rejects.toMatchObject({ code: "version_mismatch" });
    const audit = await sql<{ action: string; admin_id: string }>`SELECT action, admin_id FROM admin_audit WHERE target_id = ${p.promotion_id} ORDER BY audit_id`.execute(database.db);
    expect(audit.rows).toEqual([
      { action: "promotion.create", admin_id: "adm_marketing" },
      { action: "promotion.start", admin_id: "adm_senior" },
      { action: "promotion.pause", admin_id: "adm_senior" },
      { action: "promotion.budget", admin_id: "adm_senior" },
    ]);
  });

  it("three_languages_before_start", async () => {
    const p = await database.db.transaction().execute((trx) => createPromotion(trx, SUPER, promoInput({ texts: { sv: "Rabatt" } }), NOW));
    await expect(database.db.transaction().execute((trx) => commandPromotion(trx, SUPER, p.promotion_id, "start", p.version, NOW))).rejects.toMatchObject({ options: { reason: "three_languages_required" } });
  });

  it("save_refused_without_fraud_limits / everyone_without_budget_blocked (API reasons)", async () => {
    await expect(database.db.transaction().execute((trx) => createPromotion(trx, SUPER, promoInput({ ridesPerRider: null }), NOW))).rejects.toMatchObject({ options: { reason: "fraud_limits_required" } });
    await expect(database.db.transaction().execute((trx) => createPromotion(trx, SUPER, promoInput({ budgetMinor: null }), NOW))).rejects.toMatchObject({ options: { reason: "everyone_needs_budget" } });
  });

  it("voucher_create_unique_code (case-insensitive)", async () => {
    const make = (code: string) => database.db.transaction().execute((trx) => createVoucher(trx, SUPER, {
      code, country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", percentOff: 10, capMinor: 1000, maxUsesTotal: 10, maxUsesPerRider: 1, budgetMinor: 10000,
      startsLocal: "2026-12-01T00:00", endsLocal: "2026-12-31T00:00",
    }, NOW));
    const v = await make("Winter-26");
    expect(v.code).toBe("WINTER-26");
    await expect(make("winter-26")).rejects.toMatchObject({ code: "conflict", options: { reason: "voucher_code_taken" } });
    await expect(make("a b")).rejects.toMatchObject({ options: { reason: "voucher_code_invalid" } });
  });

  it("design_references_homecards_media_id_only", async () => {
    const p = await database.db.transaction().execute((trx) => createPromotion(trx, SUPER, promoInput({ showOnHome: true, designs: [{ mediaId: "med_abc", descriptions: { sv: "a", en: "b", fr: "c" } }] }), NOW));
    const cols = await sql<{ column_name: string }>`SELECT column_name FROM information_schema.columns WHERE table_name = 'promotion_designs' ORDER BY ordinal_position`.execute(database.db);
    expect(cols.rows.map((c) => c.column_name)).toEqual(["design_id", "promotion_id", "media_id", "enabled", "position", "descriptions", "views", "taps", "created_at"]);
    const rows = await sql<{ media_id: string }>`SELECT media_id FROM promotion_designs WHERE promotion_id = ${p.promotion_id}`.execute(database.db);
    expect(rows.rows).toEqual([{ media_id: "med_abc" }]);
    await expect(database.db.transaction().execute((trx) => createPromotion(trx, SUPER, promoInput({ designs: [{ mediaId: "med_x", bytes: "AAAA" } as never] }), NOW))).rejects.toMatchObject({ options: { reason: "design_media_id_only" } });
  });
});

describe("migration 0166", () => {
  it("migration_0166_additive: new tables only, nothing dropped, changed or rewritten", () => {
    const text = readFileSync(new URL("../../migrations/0166_promotions.sql", import.meta.url), "utf8");
    const statements = text.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    expect(statements).not.toMatch(/\b(DROP|DELETE|UPDATE|TRUNCATE|ALTER)\b/i);
    const created = [...statements.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
    expect(created).toEqual(["promotions", "promotion_designs", "promotion_enrolments", "vouchers", "voucher_redemptions", "promotion_holds"]);
    expect(statements).not.toMatch(/country_settings|promotions_enabled/);
  });

  it("setting default off: no promotions column or table for the switch, look defaults in the table", async () => {
    const d = await sql<{ column_name: string; column_default: string }>`
      SELECT column_name, column_default FROM information_schema.columns WHERE table_name = 'promotions' AND column_name IN ('band_colour', 'tag_colour') ORDER BY column_name`.execute(database.db);
    expect(d.rows).toEqual([{ column_name: "band_colour", column_default: "'#000000'::text" }, { column_name: "tag_colour", column_default: "'#2563EB'::text" }]);
  });
});
