import { badRequest } from "../http/errors.js";
import type { ConfigDoc } from "../db/schema.js";

/**
 * THE BUILD OF THE CHAT PUSH TAKES THIS FILE OUT (and its two calls in config/service.ts, and
 * test/config/away_push_not_built.test.ts). The contract copy has CountryRules.chat.awayPush (0.18.246,
 * contract.json#chat.awayPush) but this server has no code for the push: notBuilt says a value that is not off is
 * refused (400 invalid_document), so no switch stands on without doing anything. Off (false), a side left out (reads
 * as off) or no awayPush at all is taken as before. Checked on an admin's save and publish only.
 */
export function refuseAwayPush(doc: ConfigDoc, document: unknown): void {
  if (doc !== "country_rules") return;
  const away = (document as { chat?: { awayPush?: { driver?: unknown; rider?: unknown } | null } | null } | null)?.chat?.awayPush;
  if (away === undefined || away === null || typeof away !== "object") return; // the document check answers a wrong shape
  if ((away.driver !== undefined && away.driver !== false) || (away.rider !== undefined && away.rider !== false)) {
    throw badRequest("The chat push for a closed app is not on this server yet. Set both switches to Off to save.", "invalid_document");
  }
}
