import { sql } from "kysely";
import type { Executor } from "../db/db.js";

/**
 * contract.json#cardPayments.consentStored: the consent text stored with a card is the one the rider was shown. The texts
 * of his last setups are kept on his row (migration 0254), newest first.
 */
const KEPT = 5;

export async function keepConsentShown(ex: Executor, riderId: string, setupIntentId: string, text: string): Promise<void> {
  await sql`
    UPDATE riders SET card_consent_shown = (
      SELECT jsonb_agg(one ORDER BY n)
        FROM jsonb_array_elements(${JSON.stringify([{ id: setupIntentId, text }])}::jsonb || coalesce(card_consent_shown, '[]'::jsonb)) WITH ORDINALITY AS kept (one, n)
       WHERE n <= ${KEPT})
     WHERE rider_id = ${riderId}`.execute(ex);
}

/** That setup's text; without the id, or an id that is not kept: the newest one's. null = nothing kept. */
export async function consentShown(ex: Executor, riderId: string, setupIntentId?: string): Promise<string | null> {
  const row = await ex.selectFrom("riders").select("card_consent_shown").where("rider_id", "=", riderId).executeTakeFirst();
  const kept = (row?.card_consent_shown ?? []) as { id: string; text: string }[];
  return (kept.find((one) => one.id === setupIntentId) ?? kept[0])?.text ?? null;
}
