/**
 * The owner's order of 26 Dec 2026: "Remove this block anywhere. Don't block fucking anything." New, changed or old terms
 * never stop a rider from booking or a driver from going online, in no zone and no country (contract.json#legal.block).
 *
 * This is the ONE switch of that rule. Off: termsAccepted (content/routes.ts) never refuses, and the apps' answers
 * (GET /legal/{country}, /rider/content, /driver/content) never say "accept again", because the apps block by themselves
 * on that mark. Nothing is removed: what admins published, who accepted, the accept calls and the admin's own reads stay.
 * The tick at sign-up, the card consent and the wallet agreement are other rules and do not look here.
 */
const TERMS_BLOCK = false;

/** setTermsBlock is for tests only (null = back to the value above), as setWalletAgreementRequired. */
let override: boolean | null = null;
export const termsBlockOn = (): boolean => override ?? TERMS_BLOCK;
export function setTermsBlock(value: boolean | null): void {
  override = value;
}
