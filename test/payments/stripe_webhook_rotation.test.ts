import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readEnv, startupWarnings } from "../../src/env.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { stripeSignatureHeader } from "../../src/payments/stripe.js";
import { Sim, type Admin } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * Fable security M1 + M9 (2026-12-15, plan step 7):
 *   - the two Stripe webhook routes are not counted by the general write limit (Stripe sends many events from few
 *     addresses; a 429 makes Stripe retry and finally turn the endpoint off);
 *   - the signature check takes a list of secrets (comma-separated), so a secret can be rotated with no lost event;
 *   - the platform endpoint ignores events that carry `account` (a connected account's event belongs to the Connect
 *     endpoint and its own secret);
 *   - a startup warning and a card health alert when card payments are on and the Connect secret is missing.
 */
const fake = cardFake();
const NEW = "whsec_rotation_new";
const OLD = "whsec_rotation_old";
const C_NEW = "whsec_connect_new";
const C_OLD = "whsec_connect_old";
let sim: Sim;
let owner: Admin;
let n = 0;

const send = (url: string, body: object, secret: string) => {
  const raw = JSON.stringify({ livemode: false, ...body });
  return sim.app.inject({ method: "POST", url: `/api/v1/webhooks/${url}`, headers: { "content-type": "application/json", "stripe-signature": stripeSignatureHeader(raw, secret, sim.clock.now) }, payload: raw });
};
const ping = () => ({ id: `evt_rot_${++n}`, type: "test.ping", data: { object: {} } });
const seen = async (id: string) => (await sim.database.db.selectFrom("stripe_events").select("event_id").where("event_id", "=", id).executeTakeFirst()) !== undefined;

beforeAll(async () => {
  sim = await Sim.start({ stripe: { ...fake.api, webhookSecret: `${NEW},${OLD}` }, env: { RATE_LIMIT_WRITES_PER_ADDRESS_PER_MINUTE: "5", RATE_LIMIT_WRITES_PER_USER_PER_MINUTE: "5", STRIPE_CONNECT_WEBHOOK_SECRET: `${C_NEW},${C_OLD}` } });
  owner = await sim.owner();
});
const health = () => import("../../src/payments/cardHealth.js");
afterAll(async () => {
  await health().then((h) => h.setConnectSecretSet(true)).catch(() => undefined);
  setCardStripe(null);
  await sim.stop();
});

describe("M1: Stripe webhooks are not counted by the write limit", () => {
  it("200 signed webhooks in a minute from one address are all accepted (the write limit is 5)", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 200; i++) codes.push((await send(i % 2 ? "stripe" : "stripe-connect", ping(), i % 2 ? NEW : C_NEW)).statusCode);
    expect(codes.filter((c) => c !== 200)).toEqual([]);
  });
  it("a bad signature is still refused (400 bad_signature)", async () => {
    for (const url of ["stripe", "stripe-connect"]) {
      const res = await send(url, ping(), "whsec_someone_else");
      expect([res.statusCode, res.json()["reason"]], url).toEqual([400, "bad_signature"]);
    }
  });
});

describe("M9: webhook secret rotation", () => {
  it("the old and the new secret both verify, on the platform and the Connect endpoint", async () => {
    for (const [url, secret] of [["stripe", NEW], ["stripe", OLD], ["stripe-connect", C_NEW], ["stripe-connect", C_OLD]] as const) {
      const event = ping();
      expect((await send(url, event, secret)).statusCode, `${url} ${secret}`).toBe(200);
      expect(await seen(event.id)).toBe(true);
    }
  });
  it("the platform endpoint ignores an event that carries account (a connected account's event)", async () => {
    const event = { ...ping(), account: "acct_driver_1" };
    expect((await send("stripe", event, NEW)).statusCode).toBe(200);
    expect(await seen(event.id)).toBe(false);
  });
});

describe("M9: the Connect secret missing is named", () => {
  it("startup warning when Stripe card flows can run and STRIPE_CONNECT_WEBHOOK_SECRET is not set", () => {
    const keys = { MOVERA_ENV: "staging", DATABASE_URL: "postgres://u:p@h/d", JWT_SECRET: "j".repeat(40), STRIPE_SECRET_KEY: "sk_test_x", STRIPE_PUBLISHABLE_KEY: "pk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_x" };
    expect(startupWarnings(readEnv(keys)).join(" ")).toMatch(/STRIPE_CONNECT_WEBHOOK_SECRET/);
    expect(startupWarnings(readEnv({ ...keys, STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_c" })).join(" ")).not.toMatch(/STRIPE_CONNECT_WEBHOOK_SECRET/);
  });
  it("card health alert when a zone has card payments on and the Connect secret is missing; none while it is set", async () => {
    const { cardHealth, setConnectSecretSet } = await health();
    setCardStripe({ ...fake.api, webhookSecret: NEW });
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
    expect(await cardHealth(sim.database.db, sim.clock.now)).toBe(false); // this server has the secret (set at start)
    setConnectSecretSet(false);
    expect(await cardHealth(sim.database.db, sim.clock.now)).toBe(true);
    const alert = await sim.database.db.selectFrom("card_alerts").select(["alert_key", "title"]).where("alert_key", "=", "connect_webhook_secret_missing").executeTakeFirst();
    expect(alert?.title).toMatch(/Connect webhook secret/);
  });
});

describe("Fable step 7 G1: every webhook secret in the list is checked; at most two (new, old)", () => {
  const keys = { MOVERA_ENV: "staging" as const, STRIPE_SECRET_KEY: "sk_test_x", STRIPE_PUBLISHABLE_KEY: "pk_test_x" };
  it("platform secret: a bad item, an empty item or a third item = off bad_webhook_secret; one or two good ones = on", async () => {
    const { stripeKeyStatus } = await import("../../src/payments/stripeKeys.js");
    for (const hook of ["whsec_a,junk", "whsec_a,", ",whsec_a", "whsec_a,,whsec_b", "whsec_a,whsec_b,whsec_c", "whsec_"]) {
      expect(stripeKeyStatus({ ...keys, STRIPE_WEBHOOK_SECRET: hook }), hook).toEqual({ mode: "off", reason: "bad_webhook_secret" });
    }
    for (const hook of ["whsec_a", "whsec_new,whsec_old", " whsec_new , whsec_old "]) expect(stripeKeyStatus({ ...keys, STRIPE_WEBHOOK_SECRET: hook }), hook).toEqual({ mode: "test" });
  });

  it("Connect secret: a bad list answers 503 payments_unavailable (never verified with the bad item) and is named at startup", async () => {
    const { default: Fastify } = await import("fastify");
    const { stripeWebhookRoutes } = await import("../../src/payments/stripeWebhook.js");
    for (const bad of ["whsec_c,junk", "whsec_c,whsec_d,whsec_e"]) {
      const app = Fastify();
      await stripeWebhookRoutes(app, { db: sim.database.db, stripe: { ...fake.api, webhookSecret: NEW }, uses: {}, connectSecret: bad, clock: () => sim.clock.now });
      const raw = JSON.stringify({ livemode: false, ...ping() });
      const res = await app.inject({ method: "POST", url: "/api/v1/webhooks/stripe-connect", headers: { "content-type": "application/json", "stripe-signature": stripeSignatureHeader(raw, "whsec_c", sim.clock.now) }, payload: raw });
      expect(res.statusCode, bad).toBe(503); // payments_unavailable (the bare test app has no Movera error body)
      await app.close();
    }
    const env = { MOVERA_ENV: "staging", DATABASE_URL: "postgres://u:p@h/d", JWT_SECRET: "j".repeat(40), STRIPE_SECRET_KEY: "sk_test_x", STRIPE_PUBLISHABLE_KEY: "pk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_x" };
    expect(startupWarnings(readEnv({ ...env, STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_c,junk" })).join(" ")).toMatch(/STRIPE_CONNECT_WEBHOOK_SECRET is not valid/);
    expect(startupWarnings(readEnv({ ...env, STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_c,whsec_d" })).join(" ")).not.toMatch(/STRIPE_CONNECT_WEBHOOK_SECRET/);
  });
});
