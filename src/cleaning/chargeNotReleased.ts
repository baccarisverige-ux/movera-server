import { badRequest } from "../http/errors.js";
import type { ConfigDoc } from "../db/schema.js";

/**
 * THE RELEASE OF THE CLEANING FEE'S PAYOUT PART TAKES THIS FILE OUT (and its two calls in config/service.ts, and the
 * "L 17:38" test in test/cleaning/cleaning_claims_259.test.ts). Contract 0.18.260 lets a zone's pricing document set
 * fees.cleaningClaims.chargeOn (contract.json#cleaningClaims.setting), and the admin page locks the switch Off; the server
 * holds the same line, so no customer can be charged before the payout part is released: chargeOn true is refused on an
 * admin's save and publish (400 invalid_document). Off (false), left out, or no cleaningClaims at all is taken as before.
 */
export function refuseCleaningCharge(doc: ConfigDoc, document: unknown): void {
  if (doc !== "pricing") return;
  const claims = (document as { fees?: { cleaningClaims?: { chargeOn?: unknown } | null } | null } | null)?.fees?.cleaningClaims;
  if (claims === undefined || claims === null || typeof claims !== "object") return; // the document check answers a wrong shape
  if (claims.chargeOn !== undefined && claims.chargeOn !== false) {
    throw badRequest("Charging a cleaning fee is not on this server yet. Set Charge the customer to Off to save.", "invalid_document");
  }
}
