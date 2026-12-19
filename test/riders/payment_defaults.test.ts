import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { Sim, type Admin, type Rider } from "../e2e/harness.js";
import { cardFake } from "../payments/cardFake.js";

/**
 * Payment screens D-1 (P2b foundations, Fable P2 ruling 2026-12-16): the rider's default payment method PER PROFILE
 * (personal | business). GET / PUT /rider/payment-defaults; the method must be one the rider's zone offers now; a card
 * must be an active (not removed, not expired) saved card of THIS rider (another rider's card → card_not_found, the
 * answer never tells it exists); the old POST /payment-methods/default is untouched; erasure deletes the rows; the
 * admin reads both defaults (riders.read, zone scope) for the rider page row.
 */
const fake = cardFake();
let sim: Sim;
let owner: Admin;
let anna: Rider;
let bo: Rider;
const db = () => sim.database.db;
const DAY = 86_400_000;

/** A saved card of `rider`, written as POST /rider/cards writes it (expiry month / year as Stripe gives it). */
async function savedCard(rider: Rider, id: string, exp: { month: number; year: number } | null = { month: 12, year: 2030 }, removed = false) {
  await db()
    .insertInto("rider_cards")
    .values({ payment_method_id: id, rider_id: rider.id, brand: "visa", last4: "4242", created_at: sim.clock.now, removed_at: removed ? sim.clock.now : null, exp_month: exp?.month ?? null, exp_year: exp?.year ?? null })
    .execute();
}
const cardsOn = (methods: string[] = ["cash", "card", "apple_pay", "google_pay"]) =>
  sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: methods, cardPayments: { on: true, holdPercent: 20 } }));

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  owner = await sim.owner();
  anna = await sim.rider(0);
  bo = await sim.rider(1);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await cardsOn();
});

describe("D-1: a default per profile", () => {
  it("starts with none; each profile keeps its own default; GET answers both", async () => {
    const r = await sim.rider(2);
    expect((await r.get("/rider/payment-defaults")).body).toEqual({ personal: null, business: null });
    await savedCard(r, "pm_d1_two_profiles");
    const p = await r.put("/rider/payment-defaults", { profile: "personal", method: "cash" });
    expect(p.status).toBe(200);
    const b = await r.put("/rider/payment-defaults", { profile: "business", method: "card", paymentMethodId: "pm_d1_two_profiles" });
    expect(b.status).toBe(200);
    const both = (await r.get("/rider/payment-defaults")).body;
    expect(both.personal).toMatchObject({ method: "cash", paymentMethodId: null });
    expect(both.business).toMatchObject({ method: "card", paymentMethodId: "pm_d1_two_profiles" });
    expect(typeof both.business.updatedAt).toBe("string");
    expect(b.body).toEqual(both);
    // A new personal default never touches the business one.
    await r.put("/rider/payment-defaults", { profile: "personal", method: "apple_pay" });
    const again = (await r.get("/rider/payment-defaults")).body;
    expect(again.personal).toMatchObject({ method: "apple_pay", paymentMethodId: null });
    expect(again.business).toMatchObject({ method: "card", paymentMethodId: "pm_d1_two_profiles" });
  });

  it("a method the zone does not offer now is refused with the booking reasons (off, not available)", async () => {
    await cardsOn(["cash", "card"]);
    const off = await anna.put("/rider/payment-defaults", { profile: "personal", method: "apple_pay" });
    expect(off.status).toBe(400);
    expect(off.body["reason"]).toBe("payment_method_off");
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: false, holdPercent: 20 } }));
    await savedCard(anna, "pm_d1_switch_off");
    const notHere = await anna.put("/rider/payment-defaults", { profile: "business", method: "card", paymentMethodId: "pm_d1_switch_off" });
    expect(notHere.status).toBe(400);
    expect(notHere.body["reason"]).toBe("payment_method_not_available");
    // Pay in car is always there.
    expect((await anna.put("/rider/payment-defaults", { profile: "business", method: "cash" })).status).toBe(200);
    // Not a payment method at all (the wallet is the wallet-first switch, never a default).
    const wallet = await anna.put("/rider/payment-defaults", { profile: "business", method: "wallet" });
    expect(wallet.status).toBe(400);
    expect(wallet.body["reason"]).toBe("payment_method_not_available");
  });

  it("a card must be this rider's active saved card: another rider's card, a removed card, an expired card → card_not_found", async () => {
    await savedCard(bo, "pm_d1_bos_card");
    const other = await anna.put("/rider/payment-defaults", { profile: "personal", method: "card", paymentMethodId: "pm_d1_bos_card" });
    expect(other.status).toBe(400);
    expect(other.body["reason"]).toBe("card_not_found");
    const unknown = await anna.put("/rider/payment-defaults", { profile: "personal", method: "card", paymentMethodId: "pm_d1_nobodys" });
    expect(unknown.status).toBe(400);
    // The same answer for a card that exists elsewhere and one that never existed (never a leak).
    expect(unknown.body["reason"]).toBe(other.body["reason"]);
    expect(unknown.body["message"]).toBe(other.body["message"]);
    await savedCard(anna, "pm_d1_removed", { month: 12, year: 2030 }, true);
    expect((await anna.put("/rider/payment-defaults", { profile: "personal", method: "card", paymentMethodId: "pm_d1_removed" })).body["reason"]).toBe("card_not_found");
    const now = sim.clock.now;
    const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    await savedCard(anna, "pm_d1_expired", { month: lastMonth.getUTCMonth() + 1, year: lastMonth.getUTCFullYear() });
    expect((await anna.put("/rider/payment-defaults", { profile: "personal", method: "card", paymentMethodId: "pm_d1_expired" })).body["reason"]).toBe("card_not_found");
    // A card valid to the end of this month is still active.
    await savedCard(anna, "pm_d1_this_month", { month: now.getUTCMonth() + 1, year: now.getUTCFullYear() });
    expect((await anna.put("/rider/payment-defaults", { profile: "personal", method: "card", paymentMethodId: "pm_d1_this_month" })).status).toBe(200);
    // Bo's card was never written to Anna's defaults.
    expect((await anna.get("/rider/payment-defaults")).body.personal.paymentMethodId).toBe("pm_d1_this_month");
  });

  it("the body is checked: a card needs its id, other methods take none, the profile is personal or business", async () => {
    for (const body of [
      { profile: "personal", method: "card" },
      { profile: "personal", method: "cash", paymentMethodId: "pm_x" },
      { profile: "family", method: "cash" },
      { method: "cash" },
    ]) {
      const res = await anna.put("/rider/payment-defaults", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body["code"]).toBe("invalid_request");
    }
  });

  it("only a rider: no token 401, a driver 403", async () => {
    const none = await sim.request("GET", "/rider/payment-defaults", undefined, undefined, { key: null });
    expect(none.status).toBe(401);
    const driver = await sim.driver(1, null);
    expect((await driver.get("/rider/payment-defaults")).status).toBe(403);
  });

  it("the old POST /payment-methods/default is untouched (same answer as before, writes no default)", async () => {
    const r = await sim.rider(2);
    const before = (await r.get("/rider/payment-defaults")).body;
    const old = await r.post("/payment-methods/default", { method: "cash" });
    expect(old.status).toBe(200);
    expect(old.body["items"]).toEqual([{ paymentMethodId: "cash", method: "cash", isDefault: true }]);
    expect((await r.get("/rider/payment-defaults")).body).toEqual(before);
  });
});

describe("D-1: admin read (rider page row)", () => {
  it("riders.read sees both defaults (methods only); none → null", async () => {
    await savedCard(bo, "pm_d1_admin_view");
    await bo.put("/rider/payment-defaults", { profile: "personal", method: "cash" });
    await bo.put("/rider/payment-defaults", { profile: "business", method: "card", paymentMethodId: "pm_d1_admin_view" });
    const res = await owner.get(`/admin/riders/${bo.id}/payment-defaults`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ riderId: bo.id, personal: "cash", business: "card" });
    expect(JSON.stringify(res.body)).not.toContain("pm_d1_admin_view");
  });

  it("no such rider 404 rider_not_found; a rider token 403; an admin of other zones 403 zone_out_of_scope", async () => {
    const missing = await owner.get("/admin/riders/rdr_nobody_here/payment-defaults");
    expect(missing.status).toBe(404);
    expect(missing.body["reason"]).toBe("rider_not_found");
    expect((await anna.get(`/admin/riders/${bo.id}/payment-defaults`)).status).toBe(403);
    const paris = await sim.admin("viewer", ["standard-FR"]);
    const res = await paris.get(`/admin/riders/${bo.id}/payment-defaults`);
    expect(res.status).toBe(403);
    expect(res.body["reason"]).toBe("zone_out_of_scope");
  });
});

describe("D-1: erasure", () => {
  it("erasing the rider deletes both default rows", async () => {
    const r = await sim.rider(2);
    await r.put("/rider/payment-defaults", { profile: "personal", method: "cash" });
    await r.put("/rider/payment-defaults", { profile: "business", method: "cash" });
    expect((await db().selectFrom("rider_payment_defaults").select("profile").where("rider_id", "=", r.id).execute()).length).toBe(2);
    await db().deleteFrom("config_live").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
    await db().insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 99, document: JSON.stringify({ country: "SE", accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } }), published_at: sim.clock.now, published_by: null }).execute();
    expect((await r.post("/account/deletion", {})).status).toBe(202);
    await db().updateTable("riders").set({ deletion_requested_at: new Date(sim.clock.now.getTime() - 31 * DAY) }).where("rider_id", "=", r.id).execute();
    await eraseDueAccounts(db(), sim.clock.now);
    expect(await db().selectFrom("rider_payment_defaults").select("profile").where("rider_id", "=", r.id).execute()).toEqual([]);
  });
});
