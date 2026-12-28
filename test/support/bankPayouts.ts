import { sql } from "kysely";
import type { Db } from "../../src/db/db.js";

/**
 * Set-up for tests about the card job's transfers: bank payouts ON in every zone that exists now (contract.json#bankPayouts:
 * missing = off, each zone by its OWN live document). A zone that uses its country's Standard gets its own copy of it, so its
 * other settings stay the same. Straight in the table, as a seed; who may change it is tested in
 * test/config/bank_payouts_switch.test.ts, what it stops in test/payments/bank_payouts_switch_run.test.ts.
 */
export async function bankPayoutsOnEverywhere(db: Db): Promise<void> {
  const on = sql`'{"bankPayouts":{"on":true}}'::jsonb`;
  await sql`UPDATE config_live SET document = document || ${on} WHERE doc = 'driver_app_config' AND zone_id NOT LIKE 'standard-%'`.execute(db);
  await sql`INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by)
    SELECT 'driver_app_config', z.zone_id, COALESCE(s.version, 1), COALESCE(s.document, '{}'::jsonb) || jsonb_build_object('zoneId', z.zone_id) || ${on}, COALESCE(s.published_at, now()), NULL
    FROM zones z LEFT JOIN config_live s ON s.doc = 'driver_app_config' AND s.zone_id = 'standard-' || z.country
    WHERE NOT EXISTS (SELECT 1 FROM config_live l WHERE l.doc = 'driver_app_config' AND l.zone_id = z.zone_id)`.execute(db);
}
