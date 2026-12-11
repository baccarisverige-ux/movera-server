import { sql } from "kysely";
import type { Db, Trx } from "../../../src/db/db.js";
import { forgetLiveDocuments } from "../../../src/config/service.js";
import { commandPromotion, createPromotion, type PromotionInput } from "../../../src/promotions/admin.js";
import { applyPromotion, type QuoteDiscountInput } from "../../../src/promotions/quoteHook.js";
import { placeHold } from "../../../src/promotions/holds.js";
import type { AppliedDiscount } from "../../../src/promotions/engine.js";
import { FixtureGroups } from "./groups.js";

/** Shared set-up of the promotions DB tests: the per-country switch, a started promotion, a quote, a booking. */
export const SUPER = { subjectId: "adm_promo_test", role: "super" } as const;
export const NOW = new Date("2026-12-15T12:00:00Z");

/** CountryRules.promotions.enabled in the country's settings document (the country standard of country_rules). */
export async function setSwitch(db: Db, country: string, enabled: boolean): Promise<void> {
  await sql`
    INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by)
    VALUES ('country_rules', ${`standard-${country}`}, 1, ${JSON.stringify({ promotions: { enabled } })}, now(), NULL)
    ON CONFLICT (doc, zone_id) DO UPDATE SET document = jsonb_set(config_live.document, '{promotions}', ${JSON.stringify({ enabled })}::jsonb)`.execute(db);
  forgetLiveDocuments();
}

export const promoInput = (o: Partial<PromotionInput> = {}): PromotionInput => ({
  country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", names: { sv: "Jul", en: "Christmas", fr: "Noël" }, texts: { sv: "Rabatt", en: "Discount", fr: "Remise" },
  audience: "everyone", percentOff: 20, capMinor: 5000, ridesPerRider: 3, budgetMinor: 100000, startsLocal: "2026-12-01T00:00", endsLocal: "2026-12-31T00:00", ...o,
});

export async function startedPromotion(db: Db, o: Partial<PromotionInput> = {}, g: FixtureGroups = new FixtureGroups()): Promise<string> {
  return db.transaction().execute(async (trx) => {
    const p = await createPromotion(trx, SUPER, promoInput(o), NOW);
    await commandPromotion(trx, SUPER, g, p.promotion_id, "start", p.version, NOW);
    return p.promotion_id;
  });
}

export const groups = () => new FixtureGroups();

let quotes = 0;
export const quoteInput = (riderId: string, o: Partial<QuoteDiscountInput> = {}): QuoteDiscountInput => ({
  riderId, country: "SE", zoneId: "sthlm", currency: "SEK", categoryId: "standard", distanceMeters: 5000,
  fareLines: [{ code: "base", amountMinor: 20000 }], pickupAt: null, now: NOW, ...o,
});

export async function quote(db: Db, g: FixtureGroups, riderId: string, o: Partial<QuoteDiscountInput> = {}) {
  const input = quoteInput(riderId, o);
  const answer = await db.transaction().execute((trx) => applyPromotion(trx, { groups: g }, input));
  return { ...answer, quoteId: `qte_t${++quotes}` };
}

/** Booking: hold the quote's discount (trip id given = the booking became a trip). */
export async function book(ex: Db | Trx, applied: AppliedDiscount, riderId: string, quoteId: string, tripId: string | null, expiresAt = new Date(NOW.getTime() + 300_000)) {
  const run = (trx: Trx) => placeHold(trx, { applied, riderId, quoteId, tripId, currency: "SEK", expiresAt, now: NOW });
  return "isTransaction" in ex && ex.isTransaction ? run(ex as Trx) : (ex as Db).transaction().execute(run);
}

export async function promotionRow(db: Db, id: string) {
  return (await sql<{ status: string; paused_reason: string | null; paid_minor: string; held_minor: string; budget_minor: string }>`SELECT * FROM promotions WHERE promotion_id = ${id}`.execute(db)).rows[0]!;
}

/**
 * Owner HARD rule 2026-12-11 (a rider is never in two promotions at the same time): tests that share one database take
 * turns. Ends every running or paused promotion of the country, as the admin's End does (their riders are free again).
 */
export async function endRunning(db: Db, country = "SE"): Promise<void> {
  const rows = await sql<{ promotion_id: string; version: number }>`SELECT promotion_id, version FROM promotions WHERE country = ${country} AND status IN ('running', 'paused')`.execute(db);
  for (const r of rows.rows) await db.transaction().execute((trx) => commandPromotion(trx, SUPER, new FixtureGroups(), r.promotion_id, "end", r.version, NOW));
}
