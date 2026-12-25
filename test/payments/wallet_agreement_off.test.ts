import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { recordCardHold, setCardStripe } from "../../src/payments/rideCard.js";
import { checkWalletAgreement, walletAgreementRequired, walletOffSessionAllowed, WALLET_AGREEMENT } from "../../src/payments/walletAgreement.js";
import { PLACES, Sim, type Admin, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * v0.18.229 (owner 2026-12-18 "No need for this agreement." + "do NOT remove anything from the server; just TURN IT OFF";
 * contract.json#cardPayments.walletAgreement.required = false): the server checks the wallet agreement only when the
 * contract says required true. Off: a wallet booking without walletAgreement is never refused and off-session wallet
 * charges do not wait for a row; an agreement still sent is accepted and stored. GET /rider/wallet-agreement stays and
 * carries the PUBLIC publishableKey only when Stripe is on (Fable P2 B2).
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
const db = () => sim.database.db;
const onAll = () => sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
const endAll = () => db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: null }).where("ended_at", "is", null).execute();
async function book(method: string, pm: string, extra: Record<string, unknown> = {}) {
  const quotes = await rider.quote({ categoryIds: ["economy"] });
  return rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: method, paymentMethodId: pm, ...extra });
}
const rows = () => db().selectFrom("wallet_agreements").selectAll().where("rider_id", "=", rider.id).execute();

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
  await onAll();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await endAll();
});

describe("contract v0.18.229: walletAgreement.required false = turned off", () => {
  it("the contract copy says required false, and the server reads it", () => {
    expect((WALLET_AGREEMENT as { required?: unknown }).required).toBe(false);
    expect(walletAgreementRequired()).toBe(false);
  });

  it("checkWalletAgreement refuses nothing while off (no field, accepted false, an old version)", () => {
    expect(() => checkWalletAgreement("apple_pay", undefined)).not.toThrow();
    expect(() => checkWalletAgreement("google_pay", { version: WALLET_AGREEMENT.version, accepted: false })).not.toThrow();
    expect(() => checkWalletAgreement("apple_pay", { version: WALLET_AGREEMENT.version + 1, accepted: true })).not.toThrow();
  });

  it("a wallet booking without walletAgreement is booked and held (not 400 / 409); no row is written", async () => {
    await db().deleteFrom("wallet_agreements").where("rider_id", "=", rider.id).execute();
    const res = await book("apple_pay", "pm_apple_pay_off_1");
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(fake.ops("hold").length).toBe(1);
    expect(await rows()).toEqual([]);
  });

  it("an app that still sends walletAgreement is accepted and the row may be stored as before", async () => {
    await db().deleteFrom("wallet_agreements").where("rider_id", "=", rider.id).execute();
    const res = await book("google_pay", "pm_google_pay_off_2", { walletAgreement: { version: WALLET_AGREEMENT.version, accepted: true } });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect((await rows()).map((r) => r.wallet_type)).toEqual(["google_pay"]);
  });

  it("off means nobody was asked: no wallet charge without the rider (owner 2026-12-25); a card as before", async () => {
    await db().deleteFrom("wallet_agreements").where("rider_id", "=", rider.id).execute();
    expect(await walletOffSessionAllowed(db(), rider.id, "apple_pay")).toBe(false);
    expect(await walletOffSessionAllowed(db(), rider.id, "card")).toBe(true);
    expect(typeof recordCardHold).toBe("function");
  });
});

describe("GET /rider/wallet-agreement (route and table stay)", () => {
  it("Stripe on: { version, text, accepted, publishableKey } with the PUBLIC key only", async () => {
    const res = await rider.get("/rider/wallet-agreement?method=apple_pay&zoneId=Z001");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body["version"]).toBe(WALLET_AGREEMENT.version);
    expect(res.body["publishableKey"]).toBe("pk_test_fake");
    expect(JSON.stringify(res.body)).not.toMatch(/sk_|rk_|whsec_/);
  });
});

describe("GET /rider/wallet-agreement without a public key", () => {
  it("no key configured (empty), or a value that is not a pk_ key: no publishableKey in the answer", async () => {
    for (const publishableKey of ["", "sk_test_never"]) {
      setCardStripe({ ...fake.api, publishableKey });
      const res = await rider.get("/rider/wallet-agreement?method=google_pay&zoneId=Z001");
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect("publishableKey" in res.body, publishableKey).toBe(false);
      expect(JSON.stringify(res.body)).not.toContain("sk_test_never");
    }
  });
});
