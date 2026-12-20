import { describe, expect, it } from "vitest";
import { stripeFromEnv } from "../../src/payments/stripe.js";

/**
 * L-RIDER-CARD-COULDNOTSTART: the Add card page is card only. The SetupIntent asks Stripe for card only, so Stripe
 * never lists account types (klarna, ...) that the rider app's SetupIntent parser cannot read.
 */
describe("Stripe SetupIntent: card only", () => {
  it("sends payment_method_types[0]=card and no automatic_payment_methods", async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const fetcher = (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ id: "seti_1", client_secret: "seti_1_secret" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const card = stripeFromEnv({ MOVERA_ENV: "staging", STRIPE_SECRET_KEY: "sk_test_x", STRIPE_PUBLISHABLE_KEY: "pk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_x" }, fetcher)!.card!;
    const res = await card.createSetupIntent({ customerId: "cus_1", idempotencyKey: "k", metadata: { riderId: "r1" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.endsWith("/v1/setup_intents")).toBe(true);
    const form = new URLSearchParams(calls[0]!.body);
    expect(form.get("payment_method_types[0]")).toBe("card");
    expect(form.get("usage")).toBe("off_session");
    expect(form.get("customer")).toBe("cus_1");
    expect(form.get("metadata[riderId]")).toBe("r1");
    expect([...form.keys()].some((k) => k.startsWith("automatic_payment_methods"))).toBe(false);
    expect(res).toEqual({ id: "seti_1", clientSecret: "seti_1_secret" });
  });
});
