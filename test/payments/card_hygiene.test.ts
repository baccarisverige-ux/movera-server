import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readEnv } from "../../src/env.js";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { ApiError } from "../../src/http/errors.js";
import { adoptedMethodFits, checkWalletPaymentMethod } from "../../src/payments/cardLimits.js";
import { cancelOrphanHolds, ORPHAN_AFTER_MS, placeCardHold, setCardStripe } from "../../src/payments/rideCard.js";
import { StripeRefused, stripeFromEnv } from "../../src/payments/stripe.js";
import { PLACES, Sim, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * Fable security M7 / M8 / M11 / M13 (2026-12-15, plan step 14, hygiene):
 *   M7  production refuses a database URL that does not require TLS (loopback excepted);
 *   M8  a Stripe error is logged with status, error type, code and Stripe's request id (never the body); 429 / 5xx are
 *       tried once more with the same idempotency key; 401 / 403 raise a card health alert;
 *   M11 every hold carries this server's environment; the orphan sweep cancels only this environment's holds, and runs
 *       every 15 minutes (not every card job minute);
 *   M13 the two rider GETs that call Stripe have a read limit (429).
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
const db = () => sim.database.db;
const KEYS = { MOVERA_ENV: "staging" as const, STRIPE_SECRET_KEY: "sk_test_h", STRIPE_PUBLISHABLE_KEY: "pk_test_h", STRIPE_WEBHOOK_SECRET: "whsec_h" };
type Answer = { status: number; body: unknown; requestId?: string };
function scripted(answers: Answer[]) {
  const seen: Array<{ url: string; key: string | null; method: string; body: string }> = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    seen.push({ url, key: headers["idempotency-key"] ?? null, method: init.method ?? "GET", body: String(init.body ?? "") });
    const a = answers.shift() ?? { status: 200, body: { id: "pi_ok", status: "requires_capture", amount: 100 } };
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { "content-type": "application/json", ...(a.requestId ? { "request-id": a.requestId } : {}) } });
  }) as unknown as typeof fetch;
  return { seen, api: stripeFromEnv(KEYS, fetcher)! };
}
const hold = { amountMinor: 100, currency: "SEK", customerId: "cus_1", paymentMethodId: "pm_1", metadata: { purpose: "ride_fare" }, idempotencyKey: "hyg_key" };

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  await sim.driver(0, PLACES.nearSergels);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(() => {
  fake.reset();
  setCardStripe(fake.api);
});
afterEach(() => vi.restoreAllMocks());

describe("M7: production needs a database URL with TLS", () => {
  const prod = (url: string) => () => readEnv({ MOVERA_ENV: "production", DATABASE_URL: url, JWT_SECRET: "j".repeat(40), ADMIN_TOTP_KEY: Buffer.alloc(32, 7).toString("base64"), DOCUMENT_FILES_KEY: Buffer.alloc(32, 7).toString("base64") });
  it("refuses a remote URL without sslmode=require / verify-ca / verify-full", () => {
    expect(prod("postgres://u:p@db.example.com:5432/movera")).toThrow(/DATABASE_URL/);
    expect(prod("postgres://u:p@db.example.com:5432/movera?sslmode=prefer")).toThrow(/DATABASE_URL/);
  });
  it("accepts sslmode=require / verify-full, and a loopback address; staging is not checked", () => {
    expect(prod("postgres://u:p@db.example.com:5432/movera?sslmode=require")).not.toThrow();
    expect(prod("postgres://u:p@db.example.com:5432/movera?sslmode=verify-full")).not.toThrow();
    expect(prod("postgres://u:p@localhost:5432/movera")).not.toThrow();
    expect(() => readEnv({ MOVERA_ENV: "staging", DATABASE_URL: "postgres://u:p@db.example.com/m", JWT_SECRET: "j".repeat(40) })).not.toThrow();
  });
});

describe("M8: Stripe errors are logged and retried once", () => {
  it("a 500 then 200: one more try with the SAME key; the log names status, type, code and request id, never the body", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { seen, api } = scripted([{ status: 500, body: { error: { type: "api_error", code: "boom", message: "secret detail of card 4242" } }, requestId: "req_500" }]);
    const pi = await api.card!.hold(hold);
    expect(pi.id).toBe("pi_ok");
    expect(seen.map((s) => s.key)).toEqual(["hyg_key", "hyg_key"]);
    const logged = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toMatch(/"status":500/);
    expect(logged).toMatch(/api_error/);
    expect(logged).toMatch(/boom/);
    expect(logged).toMatch(/req_500/);
    expect(logged).not.toMatch(/secret detail|4242/);
  });
  it("a 429 is tried once more; two 503 in a row = payments_unavailable after exactly 2 calls", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const a = scripted([{ status: 429, body: { error: { type: "rate_limit_error" } } }]);
    expect((await a.api.card!.hold(hold)).id).toBe("pi_ok");
    expect(a.seen).toHaveLength(2);
    const b = scripted([{ status: 503, body: {} }, { status: 503, body: {} }]);
    await expect(b.api.card!.hold(hold)).rejects.toMatchObject({ options: { reason: "payments_unavailable" } });
    expect(b.seen).toHaveLength(2);
  });
  it("a 402 card decline and a 400 are never retried", async () => {
    const a = scripted([{ status: 402, body: { error: { type: "card_error", decline_code: "insufficient_funds" } } }]);
    await expect(a.api.card!.hold(hold)).rejects.toThrow(/declined/);
    expect(a.seen).toHaveLength(1);
    const b = scripted([{ status: 400, body: { error: { type: "invalid_request_error", code: "resource_missing" } } }]);
    await expect(b.api.card!.hold(hold)).rejects.toThrow(/refused/);
    expect(b.seen).toHaveLength(1);
  });
  it("a 401 / 403 raises the card health alert stripe_auth_refused", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { api } = scripted([{ status: 401, body: { error: { type: "invalid_request_error", code: "api_key_expired" } } }]);
    await expect(api.card!.hold(hold)).rejects.toBeTruthy();
    const { cardHealth } = await import("../../src/payments/cardHealth.js");
    await cardHealth(db(), sim.clock.now);
    expect(await db().selectFrom("card_alerts").select("alert_key").where("alert_key", "like", "stripe_auth_refused%").execute()).toHaveLength(1);
  });
});

describe("M11: environment tag on holds; the orphan sweep is this environment's only, every 15 minutes", () => {
  it("a hold carries metadata env = this server's environment", async () => {
    const { seen, api } = scripted([]);
    await api.card!.hold(hold);
    expect(new URLSearchParams(seen[0]!.body).get("metadata[env]")).toBe("staging");
  });
  it("the orphan sweep cancels an old untracked hold of THIS environment and never another environment's", async () => {
    const mine = await fake.card.hold({ ...hold, metadata: { purpose: "ride_fare", env: "staging" }, idempotencyKey: "orph_mine" });
    const other = await fake.card.hold({ ...hold, metadata: { purpose: "ride_fare", env: "production" }, idempotencyKey: "orph_other" });
    setCardStripe({ ...fake.api, envTag: "staging" });
    await cancelOrphanHolds(db(), new Date(sim.clock.now.getTime() + ORPHAN_AFTER_MS + 60_000));
    const cancelled = fake.ops("cancel").map((c) => c["id"]);
    expect(cancelled).toContain(mine.id);
    expect(cancelled).not.toContain(other.id);
  });
  it("the card job looks for orphans once per 15 minutes, not every minute", async () => {
    const t0 = sim.clock.now.getTime() + 10 * 86_400_000;
    for (const m of [0, 1, 5, 14, 16]) await cardJobRun(db(), new Date(t0 + m * 60_000));
    expect(fake.ops("open_holds")).toHaveLength(2);
  });
});

describe("M13: a read limit on the rider GETs that call Stripe", () => {
  it("GET /rider/cards/intents/{id}: the 31st read in a minute is 429 card_read_rate_limited", async () => {
    const pi = (await fake.card.hold({ ...hold, metadata: { purpose: "ride_fare", riderId: rider.id }, idempotencyKey: `m13:${rider.id}` })).id;
    const codes: number[] = [];
    for (let i = 0; i < 31; i++) codes.push((await rider.get(`/rider/cards/intents/${pi}`)).status);
    expect(codes.slice(0, 30).every((c) => c !== 429)).toBe(true);
    const last = await rider.get(`/rider/cards/intents/${pi}`);
    expect([last.status, last.body["reason"]]).toEqual([429, "card_read_rate_limited"]);
  });
});

describe("Fable step 14 follow-ups", () => {
  it("a POST without an idempotency key is never retried; a read (GET) and a DELETE are", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const a = scripted([{ status: 500, body: {} }]);
    await expect(a.api.card!.detachPaymentMethod("pm_x")).rejects.toBeTruthy();
    expect(a.seen).toHaveLength(1);
    const b = scripted([{ status: 503, body: {} }, { status: 200, body: { id: "pi_r", status: "requires_capture", amount: 1, metadata: {} } }]);
    expect((await b.api.card!.retrieveIntent("pi_r")).id).toBe("pi_r");
    expect(b.seen.map((s) => s.method)).toEqual(["GET", "GET"]);
    const c = scripted([{ status: 502, body: {} }, { status: 200, body: {} }]);
    await c.api.card!.deleteCustomer!("cus_r");
    expect(c.seen.map((s) => s.method)).toEqual(["DELETE", "DELETE"]);
  });
  it("the real client: a 404 on a read of one payment or card is StripeRefused resource_missing; every other failure is no answer", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const missing = { error: { type: "invalid_request_error", code: "resource_missing" } };
    const read = (status: number, op: (card: NonNullable<ReturnType<typeof scripted>["api"]["card"]>) => Promise<unknown>) => {
      const s = scripted([{ status, body: missing }, { status, body: missing }]);
      return op(s.api.card!).then(() => "ok", (e: Error) => (e instanceof StripeRefused ? e.message : ((e as ApiError).options?.reason ?? "?")));
    };
    const gone = await read(404, (c) => c.retrieveIntent("pi_x"));
    expect(gone).toContain("resource_missing");
    expect(await read(404, (c) => c.paymentMethod("pm_x"))).toBe(gone);
    for (const status of [400, 401, 403, 429, 500, 503]) expect(await read(status, (c) => c.retrieveIntent("pi_x"))).toBe("payments_unavailable");
    // A driver's payout account keeps its old answer.
    expect(await read(404, (c) => c.account("acct_x"))).toBe("payments_unavailable");
  });
  it("a payment or card Stripe does not know: a clear refusal for the rider, never 500 or 503", async () => {
    sim.clock.now = new Date(sim.clock.now.getTime() + 2 * 60_000); // past the read limit of the test above
    const get = await rider.get("/rider/cards/intents/pi_unknown");
    expect([get.status, get.body["reason"]]).toEqual([404, "payment_not_found"]);
    const save = await rider.post("/rider/cards", { paymentMethodId: "pm_missing_1", consent: true });
    expect([save.status, save.body["reason"]]).toEqual([400, "card_not_found"]);
    const ctx = { source: "wallet_check" as const, noCount: false };
    await expect(checkWalletPaymentMethod(fake.card, { method: "apple_pay", paymentMethodId: "pm_missing_2", customerId: "cus_1" }, ctx)).rejects.toMatchObject({ options: { reason: "payment_method_not_available" } });
    expect(await adoptedMethodFits(db(), fake.card, { riderId: rider.id, method: "apple_pay", paymentMethodId: "pm_missing_3" })).toBe(false);
    await expect(placeCardHold(db(), { riderId: rider.id, zoneId: "Z001", method: "card", paymentMethodId: "pi_unknown", currency: "SEK", tripId: null, amountMinor: 10_000 }, sim.clock.now, db())).rejects.toMatchObject({ options: { reason: "payment_declined" } });
  });
  it("a 429 with Retry-After waits that long (at most a few seconds) before the one retry", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const times: number[] = [];
    const fetcher = (async () => {
      times.push(Date.now());
      return times.length === 1
        ? new Response(JSON.stringify({ error: { type: "rate_limit_error" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } })
        : new Response(JSON.stringify({ id: "pi_ok", status: "requires_capture", amount: 100 }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const api = stripeFromEnv(KEYS, fetcher)!;
    await api.card!.hold(hold);
    expect(times).toHaveLength(2);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(900);
  });
  it("GET /driver/payout-account (it reads Stripe) has the read limit too: 429 card_read_rate_limited", async () => {
    const driver = await sim.driver(1, PLACES.nearSergels);
    const codes: number[] = [];
    for (let i = 0; i < 31; i++) codes.push((await driver.get("/driver/payout-account")).status);
    expect(codes.slice(0, 30).every((c) => c !== 429)).toBe(true);
    const last = await driver.get("/driver/payout-account");
    expect([last.status, last.body["reason"]]).toEqual([429, "card_read_rate_limited"]);
  });
});
