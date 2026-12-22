import { describe, expect, it } from "vitest";
import { stripeFromEnv } from "../../src/payments/stripe.js";

// L-STEP9E-REFUND-PAGING: findRefundByOp must follow Stripe's list pages (has_more / starting_after), not stop at 100.
const KEYS = { MOVERA_ENV: "staging" as const, STRIPE_SECRET_KEY: "sk_test_p", STRIPE_PUBLISHABLE_KEY: "pk_test_p", STRIPE_WEBHOOK_SECRET: "whsec_p" };

function fakeRefunds(total: number, matchAt: number | null, opKey: string) {
  const all = Array.from({ length: total }, (_, i) => ({ id: `re_${i}`, metadata: { op: i === matchAt ? opKey : `other_${i}` } }));
  const calls: string[] = [];
  const fetcher = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    calls.push(url.search);
    const limit = Number(url.searchParams.get("limit") ?? "10");
    const after = url.searchParams.get("starting_after");
    const start = after ? all.findIndex((r) => r.id === after) + 1 : 0;
    const data = all.slice(start, start + limit);
    return new Response(JSON.stringify({ object: "list", data, has_more: start + limit < all.length }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, api: stripeFromEnv(KEYS, fetcher)! };
}

describe("findRefundByOp paging", () => {
  it("finds the matching refund on page 2 (>100 refunds for one payment)", async () => {
    const { api, calls } = fakeRefunds(150, 130, "op_target");
    expect(await api.findRefundByOp!("pi_1", "op_target")).toEqual({ id: "re_130" });
    expect(calls.length).toBe(2);
    expect(calls[1]).toContain("starting_after=re_99");
  });

  it("returns null only when the whole list was read", async () => {
    const { api, calls } = fakeRefunds(150, null, "op_target");
    expect(await api.findRefundByOp!("pi_1", "op_target")).toBeNull();
    expect(calls.length).toBe(2);
  });

  it("throws (never 'not found') when the page cap is hit", async () => {
    const { api } = fakeRefunds(100 * 25, null, "op_target");
    await expect(api.findRefundByOp!("pi_1", "op_target")).rejects.toThrow(/page cap/);
  });
});
