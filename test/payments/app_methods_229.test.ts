import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { APP_METHODS, APP_SUPPORT, appMethodReady, appPaymentMethodsStatus, approveWaitSecondsOf, isAppMethod, isPaidInApp, setAppMethodReadyForTests, viewerPaymentMethod } from "../../src/payments/appMethods.js";
import { contract } from "../../src/contract/contract.js";
import { PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * v0.18.229 P2 step K2a (contract.json#appPaymentMethods; owner order 2026-12-16, Fable K0 ruling): Klarna, Revolut Pay
 * and Link exist as methods behind a country switch (default OFF) AND the server's readiness (all false). Nothing a rider
 * can reach changes: never served, every booking refused with no Stripe call, the admin cannot turn a switch on. The
 * test-only readiness path (setAppMethodReadyForTests) shows the served rule, the version gate and the viewer rule.
 * Fails on the base branch (6b651306): no src/payments/appMethods.ts, klarna is served to every app and bookable as
 * "coming soon", no appPaymentMethodsStatus, no viewer alias.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
let driver: Driver;
const NEW_APP = { "x-contract-version": "0.18.229" };
const OLD_APP = { "x-contract-version": "0.18.228" };
const ALL_READY = { klarna: { SE: true, FR: true }, revolut_pay: { FR: true }, link: { SE: true, FR: true } };

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api, now: new Date("2026-12-17T08:00:00Z") });
  rider = await sim.rider(0);
  owner = await sim.owner();
  driver = await sim.driver(0);
});
afterAll(async () => {
  setCardStripe(null);
  setAppMethodReadyForTests(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: "released" }).where("ended_at", "is", null).execute();
});
afterEach(() => setAppMethodReadyForTests(null));

/** The zone lists every method and has card payments on (the most open zone an admin can make). */
async function openZone() {
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay", "klarna", "revolut_pay", "link"], cardPayments: { on: true, holdPercent: 20 } }));
}
/** The SE standard's switches, published while the test-only readiness says ready (so the publish passes). */
async function switches(on: boolean, approveWaitSeconds?: number) {
  setAppMethodReadyForTests(ALL_READY);
  await sim.publish(owner, "country_rules", "SE", (d) => ({ ...d, appPaymentMethods: { klarna: { enabled: on }, link: { enabled: on }, revolut_pay: { enabled: false }, ...(approveWaitSeconds !== undefined ? { approveWaitSeconds } : {}) } }));
  setAppMethodReadyForTests(null);
}
const riderConfig = (headers: Record<string, string> = {}) => sim.request("GET", "/rider/config?zoneId=Z001", rider.token, undefined, { key: null, headers });
const methodsOf = (body: Json) => ({ list: body["paymentMethods"] as string[], options: (body["paymentOptions"] as Array<{ method: string; status: string }>).map((o) => `${o.method}:${o.status}`) });
async function book(method: string, extra: Json = {}) {
  const quotes = await rider.quote({ categoryIds: ["economy"] });
  expect(quotes.status, JSON.stringify(quotes.body)).toBe(201);
  const quote = quotes.body["quotes"][0];
  return rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: method, ...extra });
}
const tripCount = async () => Number((await sim.db.selectFrom("trips").select((eb) => eb.fn.countAll().as("n")).executeTakeFirstOrThrow()).n);

describe("v0.18.229 all OFF: the released server serves and takes none of the three", () => {
  it("the methods, the paper support table and readiness: every value false", () => {
    expect(APP_METHODS).toEqual(["klarna", "revolut_pay", "link"]);
    expect(APP_SUPPORT).toEqual({ klarna: { SE: ["SEK"], FR: ["EUR"] }, revolut_pay: { FR: ["EUR"] }, link: { SE: ["SEK"], FR: ["EUR"] } });
    for (const m of APP_METHODS) for (const c of ["SE", "FR", "TN", "DE"]) expect(appMethodReady(m, c), `${m} ${c}`).toBe(false);
    const ready = (contract as unknown as { appPaymentMethods: { ready: Record<string, Record<string, boolean>> } }).appPaymentMethods.ready;
    expect(Object.values(ready).flatMap((c) => Object.values(c))).toEqual([false, false, false, false, false]);
    expect(appPaymentMethodsStatus("SE")).toEqual({ klarna: { supported: true, ready: false }, revolut_pay: { supported: false, ready: false }, link: { supported: true, ready: false } });
    expect(appPaymentMethodsStatus("FR")).toEqual({ klarna: { supported: true, ready: false }, revolut_pay: { supported: true, ready: false }, link: { supported: true, ready: false } });
    expect(appPaymentMethodsStatus("TN")).toEqual({ klarna: { supported: false, ready: false }, revolut_pay: { supported: false, ready: false }, link: { supported: false, ready: false } });
  });

  it("helpers: isAppMethod, isPaidInApp (card OR app), the viewer alias, the approve wait reader (default 120, 30-600)", () => {
    expect(["klarna", "revolut_pay", "link", "card", "cash", "wallet"].map(isAppMethod)).toEqual([true, true, true, false, false, false]);
    expect(["klarna", "card", "apple_pay", "google_pay", "cash"].map(isPaidInApp)).toEqual([true, true, true, true, false]);
    expect([viewerPaymentMethod("klarna", "driver"), viewerPaymentMethod("link", "rider"), viewerPaymentMethod("klarna", "admin"), viewerPaymentMethod("cash", "driver")]).toEqual(["card", "card", "klarna", "cash"]);
    expect([undefined, {}, { appPaymentMethods: {} }, { appPaymentMethods: { approveWaitSeconds: 29 } }, { appPaymentMethods: { approveWaitSeconds: 45.5 } }].map(approveWaitSecondsOf)).toEqual([120, 120, 120, 120, 120]);
    expect([30, 300, 600].map((s) => approveWaitSecondsOf({ appPaymentMethods: { approveWaitSeconds: s } }))).toEqual([30, 300, 600]);
  });

  it("no src file calls the test-only readiness setter (readiness is changed by a server release only)", () => {
    const files: string[] = [];
    const walk = (dir: string) => readdirSync(dir).forEach((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : n.endsWith(".ts") && files.push(join(dir, n))));
    walk("src");
    const callers = files.filter((f) => readFileSync(f, "utf8").includes("setAppMethodReadyForTests") && !f.endsWith(join("payments", "appMethods.ts")));
    expect(callers).toEqual([]);
    expect(readFileSync("src/payments/appMethods.ts", "utf8").match(/setAppMethodReadyForTests\(/g)).toHaveLength(1);
  });

  it("the most open zone (every method listed, card on, Stripe) and a v0.18.229 app: none of the three is served", async () => {
    await openZone();
    const res = await riderConfig(NEW_APP);
    expect(res.status).toBe(200);
    expect(methodsOf(res.body)).toEqual({ list: ["cash", "card", "apple_pay", "google_pay"], options: ["cash:available", "card:available", "apple_pay:available", "google_pay:available"] });
  });

  it("a switch forced ON in the stored document while ready is false: still not served, and booking is refused with no Stripe call and no trip", async () => {
    await openZone();
    await switches(true);
    expect(methodsOf((await riderConfig(NEW_APP)).body).list).toEqual(["cash", "card", "apple_pay", "google_pay"]);
    const before = await tripCount();
    for (const m of APP_METHODS) {
      const res = await book(m, { paymentMethodId: "pm_card__x" });
      expect([m, res.status, res.body["reason"], res.body["message"]]).toEqual([m, 400, "payment_method_not_available", "This payment method cannot be used. Choose another one."]);
    }
    expect(fake.calls).toEqual([]);
    expect(await tripCount()).toBe(before);
    await switches(false);
  });

  it("a business ride with Klarna: 400 payment_method_not_for_business (told before 'not served'); link stays not_available", async () => {
    await openZone();
    const klarna = await book("klarna", { rideProfile: "business" });
    expect([klarna.status, klarna.body["reason"], klarna.body["message"]]).toEqual([400, "payment_method_not_for_business", "Klarna cannot be used for business rides. Choose another method."]);
    expect((await book("link", { rideProfile: "business" })).body["reason"]).toBe("payment_method_not_available");
    expect(fake.calls).toEqual([]);
  });

  it("a ride cannot switch to an app method (400 payment_method_not_available, no Stripe call)", async () => {
    await openZone();
    const cash = await book("cash");
    expect(cash.status).toBe(201);
    const tripId = cash.body["tripId"] as string;
    const res = await sim.request("PATCH", `/trips/${tripId}`, rider.token, { paymentMethod: "klarna", expectedVersion: (await rider.trip(tripId))["version"] });
    expect([res.status, res.body["reason"]]).toEqual([400, "payment_method_not_available"]);
    expect(fake.calls).toEqual([]);
  });

  it("an older rider app and a card booking get exactly what they got before (no app method anywhere)", async () => {
    await openZone();
    const none = await riderConfig();
    const old = await riderConfig(OLD_APP);
    const fresh = await riderConfig(NEW_APP);
    expect(old.body).toEqual(none.body);
    expect(fresh.body).toEqual(none.body);
  });
});

describe("v0.18.229 admin: publish refusals, the wait setting, the status read", () => {
  const put = async (appPaymentMethods: Json) => {
    const draft = await owner.get("/admin/config/country_rules?country=SE");
    const document = { ...(draft.body["document"] as Json), appPaymentMethods };
    return owner.put("/admin/config/country_rules", { expectedVersion: draft.body["version"], country: "SE", document });
  };

  it("GET /admin/config/country_rules?country=XX serves appPaymentMethodsStatus (read only)", async () => {
    const se = await owner.get("/admin/config/country_rules?country=SE");
    expect(se.body["appPaymentMethodsStatus"]).toEqual({ klarna: { supported: true, ready: false }, revolut_pay: { supported: false, ready: false }, link: { supported: true, ready: false } });
    expect((await owner.get("/admin/config/country_rules?country=FR")).body["appPaymentMethodsStatus"]).toMatchObject({ revolut_pay: { supported: true, ready: false } });
    expect((se.body["document"] as Json)["appPaymentMethodsStatus"]).toBeUndefined();
  });

  it("ON where not ready = 400 payment_method_not_ready; ON where not offered = 400 payment_method_not_supported_here; OFF always accepted", async () => {
    const klarna = await put({ klarna: { enabled: true } });
    expect([klarna.status, klarna.body["reason"]]).toEqual([400, "payment_method_not_ready"]);
    const link = await put({ link: { enabled: true } });
    expect([link.status, link.body["reason"]]).toEqual([400, "payment_method_not_ready"]);
    const revolut = await put({ revolut_pay: { enabled: true } });
    expect([revolut.status, revolut.body["reason"]]).toEqual([400, "payment_method_not_supported_here"]);
    expect((await put({ klarna: { enabled: false }, revolut_pay: { enabled: false }, link: { enabled: false } })).status).toBe(200);
    const shape = await put({ klarna: { enabled: "yes" } });
    expect([shape.status, shape.body["reason"]]).toEqual([400, "invalid_document"]);
    const extra = await put({ swish: { enabled: false } });
    expect([extra.status, extra.body["reason"]]).toEqual([400, "invalid_document"]);
  });

  it("the approve wait: whole seconds 30-600 (else 400 approve_wait_out_of_range), editable while the methods are not ready", async () => {
    for (const bad of [29, 601, 45.5, "120", null]) {
      const res = await put({ approveWaitSeconds: bad });
      expect([String(bad), res.status, res.body["reason"]]).toEqual([String(bad), 400, "approve_wait_out_of_range"]);
    }
    for (const ok of [30, 600, 120]) expect((await put({ approveWaitSeconds: ok })).status).toBe(200);
  });

  it("a publish that changes the wait or a switch is audited (config.publish on country_rules)", async () => {
    const before = await sim.db.selectFrom("admin_audit").select("action").where("action", "=", "config.publish").where("target_id", "=", "country_rules").execute();
    await sim.publish(owner, "country_rules", "SE", (d) => ({ ...d, appPaymentMethods: { ...((d["appPaymentMethods"] as Json | undefined) ?? {}), approveWaitSeconds: 90 } }));
    const after = await sim.db.selectFrom("admin_audit").select("action").where("action", "=", "config.publish").where("target_id", "=", "country_rules").execute();
    expect(after.length).toBe(before.length + 1);
    const live = await owner.get("/admin/config/country_rules?country=SE");
    expect(approveWaitSecondsOf(live.body["document"])).toBe(90);
  });
});

describe("v0.18.229 the test-only ready path: served rule, version gate, viewer rule", () => {
  it("served only to a v0.18.229 app, only where supported for the currency (revolut_pay never in SE), as available", async () => {
    await openZone();
    await switches(true);
    setAppMethodReadyForTests(ALL_READY);
    expect(methodsOf((await riderConfig(NEW_APP)).body)).toEqual({ list: ["cash", "card", "apple_pay", "google_pay", "klarna", "link"], options: ["cash:available", "card:available", "apple_pay:available", "google_pay:available", "klarna:available", "link:available"] });
    expect(methodsOf((await riderConfig(OLD_APP)).body).list).toEqual(["cash", "card", "apple_pay", "google_pay"]);
    expect(methodsOf((await riderConfig()).body).list).toEqual(["cash", "card", "apple_pay", "google_pay"]);
    // Every other condition, one at a time: zone card off, switch off. (K2c: the zone list is not a condition.)
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, cardPayments: { on: false, holdPercent: 20 } }));
    expect(methodsOf((await riderConfig(NEW_APP)).body).list).toEqual(["cash", "card", "apple_pay", "google_pay"]);
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "link"], cardPayments: { on: true, holdPercent: 20 } }));
    expect(methodsOf((await riderConfig(NEW_APP)).body).list).toEqual(["cash", "card", "klarna", "link"]);
    await switches(false);
    setAppMethodReadyForTests(ALL_READY);
    expect(methodsOf((await riderConfig(NEW_APP)).body).list).toEqual(["cash", "card"]);
  });

  it("K2c: the zone's own list is not a condition: a zone listing none of them gets the served ones after its methods, and can book them", async () => {
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["card", "cash"], cardPayments: { on: true, holdPercent: 20 } }));
    await switches(true);
    setAppMethodReadyForTests(ALL_READY);
    expect(methodsOf((await riderConfig(NEW_APP)).body)).toEqual({ list: ["card", "cash", "klarna", "link"], options: ["card:available", "cash:available", "klarna:available", "link:available"] });
    // An older app still gets the zone's own list only.
    expect(methodsOf((await riderConfig(OLD_APP)).body).list).toEqual(["card", "cash"]);
    const booked = await book("link");
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    expect(fake.calls).toEqual([]);
    await switches(false);
  });

  it("K2c: a zone list that names them while the switch is off: not served, not listed, not bookable", async () => {
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "klarna", "card", "link"], cardPayments: { on: true, holdPercent: 20 } }));
    await switches(false);
    setAppMethodReadyForTests(ALL_READY);
    expect(methodsOf((await riderConfig(NEW_APP)).body)).toEqual({ list: ["cash", "card"], options: ["cash:available", "card:available"] });
    expect((await book("klarna")).body["reason"]).toBe("payment_method_not_available");
    expect(fake.calls).toEqual([]);
  });

  it("a Klarna ride: the rider and the driver read \"card\" + appPaymentMethod (read, offer, commands, stream, replay); the admin reads klarna", async () => {
    await openZone();
    await switches(true);
    setAppMethodReadyForTests(ALL_READY);
    const booked = await book("klarna");
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    expect(fake.calls).toEqual([]);
    const tripId = booked.body["tripId"] as string;
    expect([booked.body["paymentMethod"], booked.body["appPaymentMethod"]]).toEqual(["card", "klarna"]);
    expect((await sim.db.selectFrom("trips").select("payment_method").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).payment_method).toBe("klarna");
    const riderStream = await rider.events(tripId);
    await sim.tick();
    const offer = await driver.offerFor(tripId);
    expect([offer?.["paymentMethod"], offer?.["appPaymentMethod"], offer?.["cashToCollect"]]).toEqual(["card", "klarna", { amountMinor: 0, currency: "SEK" }]);
    const accepted = await driver.accept(offer!);
    expect(accepted.status).toBe(200);
    const driverStream = await driver.events(tripId);
    const onWay = await driver.command(tripId, "head-to-pickup");
    expect([onWay.body["paymentMethod"], onWay.body["appPaymentMethod"]]).toEqual(["card", "klarna"]);
    for (const view of [await rider.trip(tripId), await driver.trip(tripId)]) expect([view["paymentMethod"], view["appPaymentMethod"]]).toEqual(["card", "klarna"]);
    const admin = (await owner.get(`/admin/trips/${tripId}`)).body;
    expect([admin["paymentMethod"], admin["appPaymentMethod"]]).toEqual(["klarna", undefined]);
    await riderStream.waitFor((e) => e.data["projection"]?.["status"] === "driver_to_pickup");
    await driverStream.waitFor((e) => e.data["projection"]?.["status"] === "driver_to_pickup");
    const projections = (s: typeof riderStream) => s.events.map((e) => e.data["projection"] as Json | undefined).filter((p): p is Json => p !== undefined);
    for (const s of [riderStream, driverStream]) {
      expect(projections(s).length).toBeGreaterThan(0);
      for (const p of projections(s)) expect([p["paymentMethod"], p["appPaymentMethod"]]).toEqual(["card", "klarna"]);
    }
    // Replays (Last-Event-ID 0: every stored event again) say the same.
    for (const replay of [await rider.events(tripId, "0"), await driver.events(tripId, "0")]) {
      await replay.waitFor((e) => e.data["projection"]?.["status"] === "driver_to_pickup");
      for (const p of projections(replay)) expect([p["paymentMethod"], p["appPaymentMethod"]]).toEqual(["card", "klarna"]);
      replay.close();
    }
    riderStream.close();
    driverStream.close();
    await switches(false);
  });
});
