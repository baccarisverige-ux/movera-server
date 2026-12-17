import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** v0.18.226 P1 step 8 (c) (contract.json#cardPayments.cardOnList, Fable rows): the card-on list holds every agreed row and no secret. */
const text = readFileSync(new URL("../../docs/CARD-ON-LIST.md", import.meta.url), "utf8");

describe("docs/CARD-ON-LIST.md", () => {
  it("has every agreed row", () => {
    for (const must of [
      "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_CONNECT_WEBHOOK_SECRET", "/webhooks/stripe-connect", "refund.failed", "setup_intent.setup_failed", "transfer.reversed", "new,old",
      "ADMIN_TOTP_KEY", "TEST and PROD", "password store", "totp-reset", "ADMIN_TEST_TOTP_SECRET", "Require two-step sign-in for every admin", "card_needs_two_factor", "two_factor_needed_for_card",
      "Second approver", "Card attempt limits", "Bank-change payout pause", "VAT", "Wallet agreement wording", "Apple Pay capability", "Google Pay", "on_behalf_of",
      "Rule T", "0178", "0212", "step-8 migration", "not built; later version", "builds", "Real-Stripe test run", "Items of other builders (filled at merge by the orchestrator)",
    ]) expect(text, must).toContain(must);
  });
  it("holds no secret, key value or e-mail address", () => {
    expect(text).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    expect(text).not.toMatch(/(sk|rk|pk)_(live|test)_[A-Za-z0-9]{4,}/);
    expect(text).not.toMatch(/whsec_[A-Za-z0-9]{6,}/);
  });
});
