import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, renewHold, setCardStripe } from "../../src/payments/rideCard.js";
import { walletOffSessionAllowed, WALLET_AGREEMENT } from "../../src/payments/walletAgreement.js";
import { PLACES, Sim, type Admin, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * P1 step 6 (Fable fix plan 6, owner Q2 2026-12-16; contract v0.18.226 cardPayments.walletAgreement): a wallet ride needs
 * the rider's agreement to later charges. Without it (or with accepted false, or from an older app) nothing is held:
 * 400 wallet_agreement_required; an old version: 409 wallet_agreement_outdated. One row per rider + wallet + version,
 * written in the booking's transaction (last_accepted_at moves at every later ride); never for a card. Off-session
 * wallet charges need a row of any version. The erase keeps the rows without the language.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
const db = () => sim.database.db;
type Json = Record<string, unknown>;
const WA = (version = WALLET_AGREEMENT.version, accepted = true) => ({ version, accepted });

const onAll = () => sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
const endAll = () => db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: null }).where("ended_at", "is", null).execute();
async function book(method: string, pm: string, extra: Json = {}) {
  const quotes = await rider.quote({ categoryIds: ["economy"] });
  return rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: method, paymentMethodId: pm, ...extra });
}
const rows = () => db().selectFrom("wallet_agreements").selectAll().where("rider_id", "=", rider.id).orderBy("wallet_type").execute();
const holds = () => fake.ops("hold").length;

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

describe("booking with Apple Pay / Google Pay", () => {
  it("no agreement, accepted false, or an old app's body (no field, no version header): 400 wallet_agreement_required, nothing held, no row", async () => {
    for (const extra of [{}, { walletAgreement: WA(undefined, false) }]) {
      const res = await book("apple_pay", "pm_apple_pay_1", extra);
      expect([res.status, res.body["reason"]], JSON.stringify(extra)).toEqual([400, "wallet_agreement_required"]);
    }
    // An older app: a plain request with no contract-version header and no walletAgreement.
    const quotes = await rider.quote({ categoryIds: ["economy"] });
    const old = await sim.app.inject({ method: "POST", url: "/api/v1/trips", headers: { authorization: `Bearer ${rider.token}`, "content-type": "application/json", "idempotency-key": `old-app-${Date.now()}` }, payload: { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "google_pay", paymentMethodId: "pm_google_pay_1" } });
    expect([old.statusCode, old.json().reason]).toEqual([400, "wallet_agreement_required"]);
    expect(holds()).toBe(0);
    expect(await rows()).toEqual([]);
  });

  it("an old version: 409 wallet_agreement_outdated, nothing held", async () => {
    const res = await book("google_pay", "pm_google_pay_2", { walletAgreement: WA(WALLET_AGREEMENT.version + 1) });
    expect([res.status, res.body["reason"]]).toEqual([409, "wallet_agreement_outdated"]);
    expect(holds()).toBe(0);
  });

  it("accepted: one row (version, hash, language, first trip) in the booking's transaction; a later ride moves only last_accepted_at; a card ride writes none", async () => {
    const first = await book("apple_pay", "pm_apple_pay_3", { walletAgreement: WA() });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const [row] = await rows();
    expect(row).toMatchObject({ wallet_type: "apple_pay", text_version: WALLET_AGREEMENT.version, first_trip_id: first.body["tripId"] });
    expect(row!.text_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.language).toMatch(/^(sv|fr|en)$/);
    await endAll();
    await new Promise((r) => setTimeout(r, 15));
    expect((await book("apple_pay", "pm_apple_pay_4", { walletAgreement: WA() })).status).toBe(201);
    const again = await rows();
    expect(again).toHaveLength(1);
    expect(again[0]!.accepted_at).toEqual(row!.accepted_at);
    expect(again[0]!.last_accepted_at.getTime()).toBeGreaterThan(row!.last_accepted_at.getTime());
    expect(again[0]!.first_trip_id).toBe(first.body["tripId"]);
    await endAll();
    await db().deleteFrom("wallet_agreements").where("rider_id", "=", rider.id).execute();
    const pm = `pm_card__${rider.id}`;
    expect((await rider.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBe(201);
    expect((await book("card", pm, { walletAgreement: WA() })).status).toBe(201);
    expect(await rows()).toEqual([]);
  });

  it("a switch TO a wallet needs it too; a refused switch (stale version) leaves no row", async () => {
    const pm = `pm_card__${rider.id}`;
    const there = await db().selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", pm).where("removed_at", "is", null).executeTakeFirst();
    if (!there) expect((await rider.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBe(201);
    await db().deleteFrom("wallet_agreements").where("rider_id", "=", rider.id).execute();
    const trip = await book("card", pm);
    const tripId = String(trip.body["tripId"]);
    const v = (await rider.get(`/trips/${tripId}`)).body["version"];
    const without = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, paymentMethod: "google_pay", paymentMethodId: `pm_gp_${tripId}` });
    expect([without.status, without.body["reason"]]).toEqual([400, "wallet_agreement_required"]);
    const stale = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v + 5, paymentMethod: "google_pay", paymentMethodId: `pm_gp_${tripId}`, walletAgreement: WA() });
    expect(stale.status).toBe(409);
    expect(await rows()).toEqual([]);
    const ok = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, paymentMethod: "google_pay", paymentMethodId: `pm_gp_${tripId}`, walletAgreement: WA() });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await rows()).map((r) => [r.wallet_type, r.first_trip_id])).toEqual([["google_pay", tripId]]);
  });
});

describe("GET /rider/wallet-agreement", () => {
  it("card on: { version, text } with the wallet's name in the rider's language; card off: the usual refusal", async () => {
    const res = await rider.get("/rider/wallet-agreement?method=apple_pay&zoneId=Z001");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body["version"]).toBe(WALLET_AGREEMENT.version);
    expect(String(res.body["text"])).toContain("Apple Pay");
    expect(String(res.body["text"])).not.toContain("{wallet}");
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, cardPayments: { on: false, holdPercent: 20 } }));
    expect((await rider.get("/rider/wallet-agreement?method=apple_pay&zoneId=Z001")).body["reason"]).toBe("payment_method_not_available");
    expect((await rider.get("/rider/wallet-agreement?method=card&zoneId=Z001")).status).toBe(400);
    await onAll();
  });
});

describe("off-session: an accepted agreement of ANY version", () => {
  it("helper: a card is always allowed; a wallet only with a row (any version)", async () => {
    await db().deleteFrom("wallet_agreements").where("rider_id", "=", rider.id).execute();
    expect(await walletOffSessionAllowed(db(), rider.id, "card")).toBe(true);
    expect(await walletOffSessionAllowed(db(), rider.id, "apple_pay")).toBe(false);
    await db().insertInto("wallet_agreements").values({ rider_id: rider.id, wallet_type: "apple_pay", text_version: 99, text_hash: "a".repeat(64), language: "sv", accepted_at: sim.clock.now, last_accepted_at: sim.clock.now, first_trip_id: null }).execute();
    expect(await walletOffSessionAllowed(db(), rider.id, "apple_pay")).toBe(true);
    expect(await walletOffSessionAllowed(db(), rider.id, "google_pay")).toBe(false);
  });

  it("renewHold of a wallet ride without a row: no new hold, the rider is asked in the app", async () => {
    const res = await book("apple_pay", "pm_apple_pay_renew", { walletAgreement: WA() });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const tripId = String(res.body["tripId"]);
    await db().deleteFrom("wallet_agreements").where("rider_id", "=", rider.id).execute();
    const before = holds();
    const row = await db().selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect(await renewHold(db(), fake.api as never, row as never, sim.clock.now)).toBe(false);
    expect(holds()).toBe(before);
    expect(await db().selectFrom("notifications").select("kind").where("trip_id", "=", tripId).where("kind", "=", "card_confirm_needed").execute()).toHaveLength(1);
  });
});

describe("erase", () => {
  it("the rider's rows stay as proof without the language", async () => {
    await db().deleteFrom("wallet_agreements").where("rider_id", "=", rider.id).execute();
    await db().insertInto("wallet_agreements").values({ rider_id: rider.id, wallet_type: "google_pay", text_version: 1, text_hash: "b".repeat(64), language: "fr", accepted_at: sim.clock.now, last_accepted_at: sim.clock.now, first_trip_id: null }).execute();
    const { eraseWalletAgreements } = await import("../../src/payments/walletAgreement.js");
    await db().transaction().execute((trx) => eraseWalletAgreements(trx, rider.id));
    expect((await rows()).map((r) => [r.wallet_type, r.text_version, r.text_hash, r.language])).toEqual([["google_pay", 1, "b".repeat(64), null]]);
  });
});

describe("the rest at the end of a wallet ride (settleTrip) needs the agreement too", () => {
  /** An ended Apple Pay ride: hold 100, fare 200, so 100 is left to charge off-session. */
  async function endedWalletRide(): Promise<string> {
    const tripId = (await rider.book()).tripId;
    const pm = `pm_apple__${rider.id}`;
    const pi = (await fake.card.hold({ amountMinor: 100, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: pm, metadata: { purpose: "ride_fare", tripId }, idempotencyKey: `wa:${tripId}` })).id;
    await db().updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_method: "apple_pay", payment_status: "captured", fare_minor: 200, wallet_applied_minor: 0, payment_method_id: pm, payment_intent_id: pi, hold_amount_minor: 100, hold_expires_at: new Date(sim.clock.now.getTime() + 3 * 86_400_000), card_state: "held" }).where("trip_id", "=", tripId).execute();
    fake.reset();
    return tripId;
  }
  const charges = (tripId: string) => db().selectFrom("card_ops").select("op_key").where("ref_id", "=", tripId).where("kind", "=", "charge").execute();

  it("no agreement: the rest is NOT charged off-session; it becomes the card debt (as a refusal does)", async () => {
    await db().deleteFrom("wallet_agreements").where("rider_id", "=", rider.id).execute();
    const tripId = await endedWalletRide();
    await cardSweep(db(), sim.clock.now);
    expect(await charges(tripId)).toEqual([]);
    expect((await db().selectFrom("trips").select("card_state").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).card_state).toBe("debt");
    expect(await db().selectFrom("rider_card_debts").select(["amount_minor"]).where("trip_id", "=", tripId).execute()).toEqual([{ amount_minor: "100" }]);
  });

  it("with an agreement (any version): the rest is charged as before", async () => {
    await db().deleteFrom("wallet_agreements").where("rider_id", "=", rider.id).execute();
    await db().insertInto("wallet_agreements").values({ rider_id: rider.id, wallet_type: "apple_pay", text_version: 1, text_hash: "c".repeat(64), language: "sv", accepted_at: sim.clock.now, last_accepted_at: sim.clock.now, first_trip_id: null }).execute();
    const tripId = await endedWalletRide();
    await cardSweep(db(), sim.clock.now);
    expect((await charges(tripId)).map((c) => c.op_key)).toEqual([`ride_extra:${tripId}:100`]);
  });
});
