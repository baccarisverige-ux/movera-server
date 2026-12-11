import type { Db } from "../../src/db/db.js";

let version = 500;
/**
 * Map cars on roads: sets CountryRules.mapCars of a country's standard rules as a publish would store it, keeping the
 * rest of the document. `{ enabled: false }` is the kill switch: GET /rider/nearby-vehicles answers as before the change.
 * The route keeps the settings for 15 s of the (test) clock; tests that change them build their own NearbyRoads or move the clock.
 */
export async function setMapCars(db: Db, country: string, mapCars: Record<string, unknown>, at: Date = new Date()): Promise<void> {
  const row = await db.selectFrom("config_live").select("document").where("doc", "=", "country_rules").where("zone_id", "=", `standard-${country}`).executeTakeFirst();
  const document = JSON.stringify({ country, ...((row?.document as Record<string, unknown> | undefined) ?? {}), mapCars });
  await db
    .insertInto("config_live")
    .values({ doc: "country_rules", zone_id: `standard-${country}`, version: ++version, document, published_at: at, published_by: null })
    .onConflict((oc) => oc.columns(["doc", "zone_id"]).doUpdateSet({ version, document, published_at: at }))
    .execute();
}
