import { describe, expect, it } from "vitest";
import { stripeFromEnv } from "../../src/payments/stripe.js";

/**
 * v0.18.226 (contract.json#cardPayments.savedCardBrandLink, walletBinding): the payment method read from Stripe.
 * A card keeps its brand; a Link payment method (no card object) reports brand "link" (was "card"); an Apple Pay /
 * Google Pay card keeps its card brand and carries its wallet type. Only new optional fields; nothing renamed.
 */
const api = (pm: Record<string, unknown>) => {
  const fetcher = (async () => new Response(JSON.stringify(pm), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  return stripeFromEnv({ MOVERA_ENV: "staging", STRIPE_SECRET_KEY: "sk_test_pm", STRIPE_PUBLISHABLE_KEY: "pk_test_pm", STRIPE_WEBHOOK_SECRET: "whsec_pm" }, fetcher)!.card!;
};

describe("Stripe payment method read: type, brand link, wallet type", () => {
  it("a card: brand, last 4 and expiry as today; type card; no wallet", async () => {
    const pm = await api({ id: "pm_1", type: "card", customer: "cus_1", card: { brand: "visa", last4: "4242", exp_month: 4, exp_year: 2030 } }).paymentMethod("pm_1");
    expect(pm).toEqual({ id: "pm_1", customerId: "cus_1", brand: "visa", last4: "4242", expMonth: 4, expYear: 2030, type: "card" });
  });
  it("a Link payment method: brand \"link\", last 4 \"0000\", no expiry", async () => {
    const pm = await api({ id: "pm_2", type: "link", customer: "cus_1", link: { email: "[REDACTED]" } }).paymentMethod("pm_2");
    expect(pm).toEqual({ id: "pm_2", customerId: "cus_1", brand: "link", last4: "0000", type: "link" });
  });
  it("an Apple Pay / Google Pay card: card brand unchanged, wallet type set", async () => {
    for (const wallet of ["apple_pay", "google_pay"]) {
      const pm = await api({ id: "pm_3", type: "card", customer: null, card: { brand: "mastercard", last4: "4444", exp_month: 1, exp_year: 2031, wallet: { type: wallet } } }).paymentMethod("pm_3");
      expect(pm).toEqual({ id: "pm_3", customerId: null, brand: "mastercard", last4: "4444", expMonth: 1, expYear: 2031, type: "card", walletType: wallet });
    }
  });
});
