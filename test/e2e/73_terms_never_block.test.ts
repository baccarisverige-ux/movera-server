import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { setWalletAgreementRequired } from "../../src/payments/walletAgreement.js";
import { contract } from "../../src/contract/contract.js";
import { cardFake } from "../payments/cardFake.js";
import { signup } from "../support/seed.js";
import { PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * The owner's order of 26 Dec 2026: "Remove this block anywhere. Don't block fucking anything." New, changed or old terms
 * never stop a rider from booking (now or later) or a driver from going online, in no zone and no country, and the apps
 * are not told to ask again. What was published and accepted stays stored; the tick at sign-up, the card consent and the
 * wallet agreement are other rules and stay as they are.
 */

const fake = cardFake();
let sim: Sim;
let rider: Rider;
let newRider: Rider;
let driver: Driver;
let holder: Driver;
let owner: Admin;
let zoneVersion = 0;
let heldTripId = "";

const text = { sv: "Villkor", fr: "Conditions", en: "Terms" };
const later = (minutes: number) => new Date(sim.clock.now.getTime() + minutes * 60_000).toISOString();
const publishZone = async (body: Json = {}) => {
  const res = await owner.post("/admin/content/legal/publish", { zoneIds: ["Z001"], title: "Terms", text, reaccept: true, ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  zoneVersion = res.body["items"][0]["version"] as number;
  return zoneVersion;
};
const publishCountry = async (reaccept = true) => {
  const { live } = (await owner.get("/admin/legal/SE")).body as { live: Json };
  const res = await owner.post("/admin/legal/SE/publish", { terms: live["terms"], privacy: live["privacy"], reaccept });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body["version"] as number;
};
async function book(who: Rider, extra: Json = {}) {
  const when = extra["scheduledAt"] ? { kind: "scheduled", scheduledAt: extra["scheduledAt"] } : { kind: "live" };
  const quotes = await who.quote({ categoryIds: ["economy"], ...(extra["scheduledAt"] ? when : {}) });
  expect(quotes.status, JSON.stringify(quotes.body)).toBe(201);
  return who.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], paymentMethod: "cash", ...when, ...extra });
}
async function setOnline(who: Driver, onlineStatus: "online" | "offline") {
  const profile = (await who.get("/driver/profile")).body;
  return who.post("/driver/availability", { expectedVersion: profile["version"], onlineStatus, ...(onlineStatus === "online" ? { location: who.fix(PLACES.nearSergels) } : {}) });
}
const legalItem = async (who: Rider | Driver, path: string) => ((await who.get(path)).body["items"] as Json[]).find((i) => i["slot"] === "legal");

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  newRider = await sim.rider(1);
  driver = await sim.driver(1, null);
  holder = await sim.driver(2, PLACES.nearSergels);
  owner = await sim.owner();
  // `holder` takes a booked ride before the terms change (his case below opens it again: beforeEach ends every ride).
  const held = await book(rider, { scheduledAt: later(180) });
  heldTripId = held.body["tripId"] as string;
  const took = await holder.post(`/driver/reservations/${heldTripId}/accept`, { expectedVersion: held.body["version"] });
  expect(took.status, JSON.stringify(took.body)).toBe(200);
  // Everybody but newRider accepted the first version of both texts; then both change and ask again.
  const zone = await publishZone();
  const country = await publishCountry();
  for (const who of [rider, driver, holder]) {
    expect((await who.post("/account/terms/accept", { contentVersion: zone })).status).toBe(204);
    expect((await who.post("/account/legal/accept", { country: "SE", version: country })).status).toBe(204);
  }
  await publishZone();
  await publishCountry();
});
afterAll(async () => {
  setCardStripe(null);
  setWalletAgreementRequired(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: null }).where("ended_at", "is", null).execute();
});

describe("terms never block (owner 26 Dec 2026)", () => {
  it("a rider with an old acceptance books a ride now", async () => {
    const res = await book(rider);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  it("a rider with an old acceptance books a ride for later", async () => {
    const res = await book(rider, { scheduledAt: later(180) });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  it("a rider who never accepted anything books now and later", async () => {
    for (const extra of [{}, { scheduledAt: later(180) }]) {
      const res = await book(newRider, extra);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    }
  });

  it("a driver with an old acceptance goes online", async () => {
    const res = await setOnline(driver, "online");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body["onlineStatus"]).toBe("online");
    expect((await setOnline(driver, "offline")).status).toBe(200);
  });

  it("a driver who holds a booked ride goes offline and online again", async () => {
    await sim.db.updateTable("trips").set({ ended_at: null, status: "accepted" }).where("trip_id", "=", heldTripId).execute();
    const off = await setOnline(holder, "offline");
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    const res = await setOnline(holder, "online");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body["onlineStatus"]).toBe("online");
  });

  it("a zone text whose end date has passed stops nobody", async () => {
    await publishZone({ expiresAt: later(1) });
    await sim.advance(65);
    const res = await book(rider);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect((await setOnline(driver, "online")).status).toBe(200);
    expect((await setOnline(driver, "offline")).status).toBe(200);
    await publishZone();
  });
});

describe("the apps are not told to ask again; what is stored stays", () => {
  it("GET /legal/{country} carries no re-accept mark, also when a later version was published without it", async () => {
    const read = async () => (await sim.app.inject({ method: "GET", url: "/api/v1/legal/SE" })).json();
    expect(await read()).toMatchObject({ source: "admin", reaccept: false, reacceptFrom: null });
    const version = await publishCountry(false);
    expect(await read()).toMatchObject({ version, reaccept: false, reacceptFrom: null });
    await publishCountry();
  });

  it("GET /rider/content and /driver/content send the text without the mark, also after a rollback", async () => {
    const check = async () => {
      for (const item of [await legalItem(rider, "/rider/content?zoneId=Z001"), await legalItem(driver, "/driver/content?zoneId=Z001")]) {
        expect(item).toMatchObject({ slot: "legal", title: "Terms", text, version: zoneVersion });
        expect(item!["reaccept"]).not.toBe(true);
      }
    };
    await publishZone();
    await check();
    const rolled = await owner.post("/admin/content/legal/rollback", { zoneId: "Z001", version: 1 });
    expect(rolled.status, JSON.stringify(rolled.body)).toBe(200);
    zoneVersion = rolled.body["version"] as number;
    await check();
  });

  it("the admin still reads what was published and accepted", async () => {
    const country = (await owner.get("/admin/legal/SE")).body;
    expect(country["live"]).toMatchObject({ source: "admin", reaccept: true });
    expect((country["history"] as Json[]).at(-1)).toMatchObject({ version: 1, reaccept: true });
    const items = (await owner.get("/admin/content?zoneId=Z001")).body["items"] as Json[];
    expect(items.find((i) => i["slot"] === "legal")).toMatchObject({ reaccept: true });
    const accepted = (await owner.get("/admin/content/legal/acceptances?zoneId=Z001")).body["items"] as Json[];
    expect(accepted.map((a) => [a["subjectId"], a["contentVersion"]]).sort()).toEqual([[driver.id, 1], [holder.id, 1], [rider.id, 1]].sort());
    expect(await sim.db.selectFrom("legal_acceptances").select("subject_id").where("version", "=", 1).execute()).toHaveLength(3);
  });

  it("accepting still works and is stored", async () => {
    expect((await newRider.post("/account/terms/accept", { contentVersion: zoneVersion + 5 })).body["reason"]).toBe("terms_version_not_current");
    expect((await newRider.post("/account/terms/accept", { contentVersion: zoneVersion })).status).toBe(204);
    const accepted = (await owner.get("/admin/content/legal/acceptances?zoneId=Z001")).body["items"] as Json[];
    expect(accepted.find((a) => a["subjectId"] === newRider.id)).toMatchObject({ contentVersion: zoneVersion });
  });
});

describe("not touched: sign-up tick, card consent, wallet agreement", () => {
  it("a new driver's details without the terms tick are still refused; with it the acceptance is stored", async () => {
    await sim.db.updateTable("drivers").set({ account_status: "pending", terms_accepted_at: null }).where("driver_id", "=", driver.id).execute();
    const details = signup({ firstName: "Nils", lastName: "Ny", dateOfBirth: "1988-04-01", email: "nils@example.test", country: "SE", cityId: "stockholm_lan", language: "sv", accountType: "driver", termsAccepted: false });
    expect((await driver.post("/driver/onboarding", details)).status).toBe(400);
    const without: Json = { ...details };
    delete without["termsAccepted"];
    expect((await driver.post("/driver/onboarding", without)).status).toBe(400);
    const row = () => sim.db.selectFrom("drivers").select(["terms_accepted_at", "account_status"]).where("driver_id", "=", driver.id).executeTakeFirstOrThrow();
    expect(await row()).toMatchObject({ terms_accepted_at: null, account_status: "pending" });
    const ok = await driver.post("/driver/onboarding", { ...details, termsAccepted: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await row()).terms_accepted_at).not.toBeNull();
  });

  it("a card is still saved only with the card consent, and the consent text is stored with it", async () => {
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
    const pm = `pm_card__${rider.id}`;
    for (const body of [{ paymentMethodId: pm }, { paymentMethodId: pm, consent: false }]) expect((await rider.post("/rider/cards", body)).status).toBe(400);
    expect((await rider.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBe(201);
    const card = await sim.db.selectFrom("rider_cards").select(["consent_text", "consent_at"]).where("payment_method_id", "=", pm).executeTakeFirstOrThrow();
    const texts = (contract as unknown as { cardPayments: { consentTexts: Record<string, string> } }).cardPayments.consentTexts;
    expect(Object.values(texts)).toContain(card.consent_text);
    expect(card.consent_at).not.toBeNull();
  });

  it("the wallet agreement keeps its own switch: off as today, and when on it still refuses", async () => {
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
    // The newest texts are accepted here, so this case is about the wallet agreement only.
    const country = (await owner.get("/admin/legal/SE")).body["live"]["version"] as number;
    expect((await rider.post("/account/terms/accept", { contentVersion: zoneVersion })).status).toBe(204);
    expect((await rider.post("/account/legal/accept", { country: "SE", version: country })).status).toBe(204);
    const today = await book(rider, { paymentMethod: "apple_pay", paymentMethodId: "pm_apple_pay_t1" });
    expect(today.status, JSON.stringify(today.body)).toBe(201);
    await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: null }).where("ended_at", "is", null).execute();
    setWalletAgreementRequired(true);
    try {
      const res = await book(rider, { paymentMethod: "apple_pay", paymentMethodId: "pm_apple_pay_t2" });
      expect([res.status, res.body["reason"]]).toEqual([400, "wallet_agreement_required"]);
    } finally {
      setWalletAgreementRequired(null);
    }
  });
});
