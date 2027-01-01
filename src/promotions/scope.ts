import { sql, type RawBuilder } from "kysely";
import type { Executor } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { promotionById } from "./store.js";

/**
 * The one country check of promotions and vouchers (contract.json#promotions.rolesNote, vouchers.moneyRules.scope): an
 * admin may act in a country when he has all zones, or at least one of his zones is in it. Single zones are not compared.
 */
type Scoped = { subjectId?: string; zones?: readonly string[] };

export async function coversCountry(ex: Executor, who: Scoped, country: string): Promise<boolean> {
  const zones = who.zones ?? [];
  if (zones.includes("*")) return true;
  if (zones.length === 0) return false;
  const hit = await ex.selectFrom("zones").select("zone_id").where("zone_id", "in", [...zones]).where("country", "=", country).executeTakeFirst();
  return hit !== undefined;
}

export async function requireCountry(ex: Executor, who: Scoped, country: string): Promise<void> {
  if (!(await coversCountry(ex, who, country))) throw new ApiError("forbidden", "This country is outside your scope.", { reason: "zone_out_of_scope" });
}

/**
 * Before an admin reads or changes one promotion: its country is his. `lock` for a change: the row stays locked, so its
 * country cannot change between this check and the write. An unknown id passes: the call itself answers it (404).
 */
export async function requirePromotionCountry(ex: Executor, who: Scoped, promotionId: string, lock = false): Promise<void> {
  const p = await promotionById(ex, promotionId, lock);
  if (p !== null) await requireCountry(ex, who, p.country);
}

/** The same rule as a filter on a country column, for lists. */
export const inCountriesOf = (who: Scoped, country: RawBuilder<unknown>): RawBuilder<boolean> =>
  (who.zones ?? []).includes("*") ? sql<boolean>`TRUE` : sql<boolean>`${country} IN (SELECT z.country FROM zones z WHERE z.zone_id = ANY (${[...(who.zones ?? [])]}::text[]))`;
