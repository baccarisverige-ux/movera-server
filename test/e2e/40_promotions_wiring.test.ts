import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { PLACEHOLDER_CARD_ID, placeholderPng } from "../../src/promotions/cards.js";
import { sweepPromotions, wireHooks } from "../../src/promotions/wire.js";
import { runRecount } from "../../src/riders/groups/recount.js";
import { bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * v0.18.213 draft (Lane B job 2 step b2, the wiring; owner D1 "promotions stay OFF at launch"): the promotions engine
 * joined to a real ride through the HTTP API (quote → booking → board → paid end / cancel), with the two country
 * switches (CountryRules.promotions.enabled, CountryRules.moveraCredit.enabled). The first block proves the rule of the
 * job: with the switch OFF a started promotion changes NOTHING (the quote answer is the same, key for key).
 */

let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let other: Rider;
let driver: Driver;
let owner: Admin;

const promotion = (o: Json = {}): Json => ({
  country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", names: { sv: "Höst", en: "Autumn", fr: "Automne" }, texts: { sv: "20 % rabatt", en: "20 % off", fr: "20 % de remise" },
  audience: "everyone", percentOff: 20, capMinor: 5000, ridesPerRider: 2, budgetMinor: 100000, startsLocal: "2026-10-01T00:00", endsLocal: "2026-11-30T00:00", ...o,
});

/** The two country switches, written the way the tests of both jobs write them (the live country standard of SE). */
async function setSwitches(promotions: boolean, moveraCredit: boolean) {
  const document = JSON.stringify({ promotions: { enabled: promotions }, moveraCredit: { enabled: moveraCredit } });
  await sql`
    INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by) VALUES ('country_rules', 'standard-SE', 1, ${document}, now(), NULL)
    ON CONFLICT (doc, zone_id) DO UPDATE SET document = config_live.document || ${document}::jsonb`.execute(sim.db);
  forgetLiveDocuments();
}

/** Ends every running or paused promotion of SE (owner rule: one promotion per rider at a time, so tests take turns). */
async function endOthers(): Promise<void> {
  for (const status of ["running", "paused"]) {
    for (const old of (await owner.get(`/admin/promotions?country=SE&status=${status}&limit=200`)).body["promotions"] as Json[]) {
      const end = await owner.post(`/admin/promotions/${old["promotionId"]}/end`, { expectedVersion: old["version"] });
      expect(end.status, JSON.stringify(end.body)).toBe(200);
    }
  }
}

/** Dates after every promotion the tests start: a draft that overlaps nothing. */
const LATER = { startsLocal: "2027-03-01T00:00", endsLocal: "2027-03-31T00:00" };

/** A started promotion, made through the admin API with the switch on (start is refused while it is off). */
async function started(o: Json = {}): Promise<Json> {
  await endOthers();
  const made = await owner.post("/admin/promotions", promotion({ cardId: PLACEHOLDER_CARD_ID, ...o }));
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const start = await owner.post(`/admin/promotions/${made.body["promotionId"]}/start`, { expectedVersion: made.body["version"] });
  expect(start.status, JSON.stringify(start.body)).toBe(200);
  return start.body;
}

const row = async (id: string) => (await sql<{ status: string; paused_reason: string | null; paid_minor: string; held_minor: string }>`SELECT status, paused_reason, paid_minor, held_minor FROM promotions WHERE promotion_id = ${id}`.execute(sim.db)).rows[0]!;
const holds = async (tripId: string) => (await sql<{ state: string; amount_minor: string; release_reason: string | null }>`SELECT state, amount_minor, release_reason FROM promotion_holds WHERE trip_id = ${tripId}`.execute(sim.db)).rows;
const count = async (table: "promotion_holds" | "promotion_enrolments") => Number((await sql<{ n: string }>`SELECT count(*) AS n FROM ${sql.table(table)}`.execute(sim.db)).rows[0]!.n);
const credits = async (tripId: string) => (await sim.db.selectFrom("earnings_entries").select(["amount_minor"]).where("trip_id", "=", tripId).where("kind", "=", "movera_credit").execute()).map((e) => Number(e.amount_minor));
/** A quote answer without what differs between any two calls (ids, times). */
const stable = (body: Json) => JSON.parse(JSON.stringify(body, (key, value) => (["quoteId", "expiresAt", "serverTime", "requestId", "pickupEtaSeconds"].includes(key) ? undefined : value)));
const discountOf = (trip: Json) => (trip["fareLines"] as Json[]).filter((l) => l["code"] === "discount");

async function finish(tripId: string) {
  await sim.advance(60);
  await driver.moveTo(PLACES.medborgar);
  await sim.advance(17 * 60);
  await driver.moveTo(PLACES.medborgar);
  const done = await driver.command(tripId, "complete");
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  return done.body;
}

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  other = await sim.rider(1);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
  // The first look at the library makes the ready-made placeholder card.
  expect((await owner.get("/admin/promotions/cards")).body["cards"]).toMatchObject([{ cardId: PLACEHOLDER_CARD_ID, builtIn: true, archived: false }]);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("switch OFF = today", () => {
  let before: Json;
  let promotionId: string;

  it("switch_off_quote_unchanged: a running promotion changes no key of the quote answer", async () => {
    const first = await rider.quote();
    expect(first.status).toBe(201);
    before = stable(first.body);
    // A promotion is started while the switches are on, then both go off (the launch state, D1).
    await setSwitches(true, true);
    promotionId = (await started())["promotionId"];
    await setSwitches(false, false);
    const after = await rider.quote();
    expect(after.status).toBe(201);
    expect(stable(after.body)).toEqual(before);
    for (const q of after.body["quotes"] as Json[]) expect(q).not.toHaveProperty("appliedDiscount");
    expect(await count("promotion_enrolments")).toBe(0);
  });

  it("promotions_on_credit_off_quote_unchanged: no discount is shown where Movera cannot credit the driver", async () => {
    await setSwitches(true, false);
    const after = await rider.quote();
    expect(stable(after.body)).toEqual(before);
    expect(await count("promotion_enrolments")).toBe(0);
    await setSwitches(false, false);
  });

  it("switch_off_ride_unchanged: booking, boarding and the paid end hold, credit and count nothing", async () => {
    const { tripId, quote } = await bookAndAccept(sim, rider, driver);
    expect(discountOf(await rider.trip(tripId))).toEqual([]);
    await drive(driver, tripId, "in_trip");
    const done = await finish(tripId);
    expect(done["fare"]).toEqual(quote["total"]);
    expect(done).not.toHaveProperty("moveraCredit");
    expect(await credits(tripId)).toEqual([]);
    expect(await count("promotion_holds")).toBe(0);
    expect(await row(promotionId)).toMatchObject({ paid_minor: "0", held_minor: "0", status: "running" });
  });

  it("switch_off_rider_sees_no_promotion and a start is refused (409 promotions_off)", async () => {
    const active = await rider.get("/rider/promotions/active");
    expect(active.status).toBe(200);
    expect(active.body["promotion"]).toBeNull();
    // The first promotion is ended first (one promotion per rider: nothing else can be saved while "everyone" runs).
    const p = await owner.get(`/admin/promotions/${promotionId}`);
    expect((await owner.post(`/admin/promotions/${promotionId}/end`, { expectedVersion: p.body["version"] })).status).toBe(200);
    const draft = await owner.post("/admin/promotions", promotion({ cardId: PLACEHOLDER_CARD_ID, ...LATER }));
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const start = await owner.post(`/admin/promotions/${draft.body["promotionId"]}/start`, { expectedVersion: draft.body["version"] });
    expect(start.status).toBe(409);
    expect(start.body["reason"]).toBe("promotions_off");
  });
});

describe("switch ON: one ride, quote to paid end", () => {
  let promo: Json;
  let amount: number;

  it("quote_applies_discount: total stays the full price, appliedDiscount is 20 % capped, paid by Movera", async () => {
    await setSwitches(true, true);
    promo = await started();
    const quotes = await rider.quote({ categoryIds: ["economy"] });
    const quote = quotes.body["quotes"][0] as Json;
    const ridePart = (quote["fareLines"] as Json[]).filter((l) => ["base", "distance", "time", "minimum_adjust", "surge"].includes(l["code"])).reduce((s, l) => s + l["amount"]["amountMinor"], 0);
    amount = Math.min(5000, Math.floor((ridePart * 20 + 50) / 100));
    expect(amount).toBeGreaterThan(0);
    expect(quote["appliedDiscount"]).toEqual({ source: "promotion", id: promo["promotionId"], amount: { amountMinor: amount, currency: "SEK" }, percentOff: 20, paidBy: "movera" });
    const plain = await other.quote({ categoryIds: ["economy"], paymentMethod: "card" });
    expect(plain.body["quotes"][0]).not.toHaveProperty("appliedDiscount");
    expect(plain.body["quotes"][0]["total"]).toEqual(quote["total"]);
  });

  it("active_promotion: the rider's Home ticket reads the real route", async () => {
    await sql`UPDATE riders SET last_seen_zone_id = 'Z001', language = 'sv' WHERE rider_id = ${rider.id}`.execute(sim.db);
    const active = await rider.get("/rider/promotions/active");
    expect(active.status).toBe(200);
    expect(active.body["promotion"]).toMatchObject({ id: promo["promotionId"], title: "Höst", text: "20 % rabatt", percentOff: 20, ridesLeft: 2, ridesTotal: 2, maxDiscountMinor: 5000, currency: "SEK", rideTypes: [], look: { bandColour: "#000000", tagColour: "#2563EB" }, card: { id: PLACEHOLDER_CARD_ID, alt: "Erbjudande från Movera", width: 360, height: 300 } });
    // The picture itself: public by its unguessable address, the stored bytes, cached for good.
    const url = active.body["promotion"]["card"]["urls"]["3x"] as string;
    const picture = await fetch(`${sim.base.replace(/\/api\/v1$/, "")}${url}`);
    expect(picture.status).toBe(200);
    expect(picture.headers.get("content-type")).toBe("image/png");
    expect(picture.headers.get("cache-control")).toContain("immutable");
    expect(Buffer.from(await picture.arrayBuffer()).equals(placeholderPng())).toBe(true);
  });

  it("hold_at_booking → board_fixes_credit → finish_counts: cash + credit = fare, budget counts what was paid", async () => {
    const { tripId, quote } = await bookAndAccept(sim, rider, driver);
    expect(await holds(tripId)).toEqual([{ state: "held", amount_minor: String(amount), release_reason: null }]);
    expect(await row(promo["promotionId"])).toMatchObject({ held_minor: String(amount), paid_minor: "0" });
    expect(discountOf(await rider.trip(tripId))).toEqual([{ code: "discount", amount: { amountMinor: -amount, currency: "SEK" }, paidBy: "movera", source: { type: "promotion", id: promo["promotionId"] } }]);
    const boarded = await drive(driver, tripId, "rider_onboard");
    expect(boarded["moveraCredit"]).toEqual({ amountMinor: amount, currency: "SEK" });
    await drive(driver, tripId, "in_trip");
    const done = await finish(tripId);
    expect(done["fare"]).toEqual(quote["total"]);
    expect(done["moveraCredit"]).toEqual({ amountMinor: amount, currency: "SEK" });
    const trip = await sim.db.selectFrom("trips").select(["cash_collected_minor", "fare_minor"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect(Number(trip.cash_collected_minor) + amount).toBe(Number(trip.fare_minor));
    expect(await credits(tripId)).toEqual([amount]);
    expect(await holds(tripId)).toEqual([{ state: "counted", amount_minor: String(amount), release_reason: null }]);
    expect(await row(promo["promotionId"])).toMatchObject({ held_minor: "0", paid_minor: String(amount), status: "running" });
  });

  it("results_and_list: rides, riders, discount given and credit paid agree with the ledger", async () => {
    const results = await owner.get(`/admin/promotions/${promo["promotionId"]}/results`);
    expect(results.status).toBe(200);
    expect(results.body).toMatchObject({ rides: 1, riders: 1, ridersReached: 1, discountGiven: { amountMinor: amount, currency: "SEK" }, creditPaid: { amountMinor: amount, currency: "SEK" }, budget: { amountMinor: 100000, currency: "SEK" }, budgetLeft: { amountMinor: 100000 - amount, currency: "SEK" } });
    const list = await owner.get("/admin/promotions?country=SE&status=running");
    expect(list.status).toBe(200);
    expect(list.body["promotions"]).toHaveLength(1);
    expect(list.body["promotions"][0]).toMatchObject({ promotionId: promo["promotionId"], status: "running", budgetUsed: { amountMinor: amount, currency: "SEK" }, budget: { amountMinor: 100000, currency: "SEK" } });
    expect((await rider.get("/rider/promotions/active")).body["promotion"]).toMatchObject({ ridesLeft: 1 });
  });

  it("cancel_releases_hold: the budget and the rider's ride come back", async () => {
    const { tripId } = await rider.book();
    expect((await row(promo["promotionId"])).held_minor).toBe(String(amount));
    const cancel = await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    expect(await holds(tripId)).toMatchObject([{ state: "released" }]);
    expect(await row(promo["promotionId"])).toMatchObject({ held_minor: "0", paid_minor: String(amount) });
    expect((await rider.get("/rider/promotions/active")).body["promotion"]).toMatchObject({ ridesLeft: 1 });
  });

  it("booking_refused_when_discount_gone: a paused promotion gives 409 discount_not_available, never a silent full price", async () => {
    const quotes = await rider.quote({ categoryIds: ["economy"] });
    const quote = quotes.body["quotes"][0] as Json;
    expect(quote).toHaveProperty("appliedDiscount");
    const now = await owner.get(`/admin/promotions/${promo["promotionId"]}`);
    const paused = await owner.post(`/admin/promotions/${promo["promotionId"]}/pause`, { expectedVersion: now.body["version"] });
    expect(paused.body).toMatchObject({ status: "paused", pausedReason: "admin" });
    const res = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "cash" });
    expect(res.status).toBe(409);
    expect(res.body["reason"]).toBe("discount_not_available");
    expect(await sim.db.selectFrom("trips").select("trip_id").where("quote_id", "=", quote["quoteId"]).execute()).toEqual([]);
    const fresh = await rider.quote({ categoryIds: ["economy"] });
    expect(fresh.body["quotes"][0]).not.toHaveProperty("appliedDiscount");
    const again = await owner.post(`/admin/promotions/${promo["promotionId"]}/start`, { expectedVersion: paused.body["version"] });
    expect(again.body).toMatchObject({ status: "running" });
  });

  it("board_refuses_shared_account: no credit is fixed, the rider pays the full fare, the hold is released", async () => {
    await sql`UPDATE riders SET email = 'same@movera.test' WHERE rider_id = ${other.id}`.execute(sim.db);
    await sql`UPDATE drivers SET email = 'same@movera.test' WHERE driver_id = ${driver.id}`.execute(sim.db);
    const { tripId, quote } = await bookAndAccept(sim, other, driver);
    expect(quote).toHaveProperty("appliedDiscount");
    const boarded = await drive(driver, tripId, "rider_onboard");
    expect(boarded).not.toHaveProperty("moveraCredit");
    expect(discountOf(boarded)).toEqual([]);
    expect(await holds(tripId)).toEqual([{ state: "released", amount_minor: String(amount), release_reason: "shared_account" }]);
    await drive(driver, tripId, "in_trip");
    const done = await finish(tripId);
    expect(await credits(tripId)).toEqual([]);
    const trip = await sim.db.selectFrom("trips").select(["cash_collected_minor", "fare_minor"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect(Number(trip.cash_collected_minor)).toBe(Number(trip.fare_minor));
    expect(done["fare"]).toEqual(quote["total"]);
    await sql`UPDATE drivers SET email = NULL WHERE driver_id = ${driver.id}`.execute(sim.db);
  });

  it("count_failure_never_fails_the_trip_end; the sweep settles it from the ledger", async () => {
    await sql`UPDATE riders SET email = NULL WHERE rider_id = ${other.id}`.execute(sim.db);
    const { tripId } = await bookAndAccept(sim, other, driver);
    await drive(driver, tripId, "in_trip");
    wireHooks.beforeSettle = async () => {
      throw new Error("test: the count step fails");
    };
    try {
      await finish(tripId);
    } finally {
      delete wireHooks.beforeSettle;
    }
    expect(await credits(tripId)).toEqual([amount]);
    expect(await holds(tripId)).toMatchObject([{ state: "held" }]);
    await sim.advance(10 * 60);
    expect(await sim.db.transaction().execute((trx) => sweepPromotions(trx, sim.clock.now))).toBe(1);
    expect(await holds(tripId)).toEqual([{ state: "counted", amount_minor: String(amount), release_reason: null }]);
    expect(await row(promo["promotionId"])).toMatchObject({ held_minor: "0", paid_minor: String(amount * 2) });
  });
});

describe("admin: read, edit, budget, sweep", () => {
  it("edit_draft_then_locked_fields_when_running", async () => {
    await endOthers();
    const made = await owner.post("/admin/promotions", promotion({ audience: "picked", pickedRiderIds: [rider.id], names: { en: "Draft" }, texts: {} }));
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ status: "draft", audience: "picked", pickedRiderIds: [rider.id], cap: { amountMinor: 5000, currency: "SEK" }, look: { bandColour: "#000000", tagColour: "#2563EB" }, designs: [] });
    const id = made.body["promotionId"];
    const edited = await owner.put(`/admin/promotions/${id}`, { expectedVersion: made.body["version"], promotion: promotion({ audience: "picked", pickedRiderIds: [rider.id, other.id], percentOff: 30, designs: [{ mediaId: "med_1", descriptions: { en: "One" } }] }) });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body).toMatchObject({ percentOff: 30, version: made.body["version"] + 1, pickedRiderIds: [rider.id, other.id], designs: [{ mediaId: "med_1", enabled: true }] });
    expect((await owner.put(`/admin/promotions/${id}`, { expectedVersion: made.body["version"], promotion: promotion() })).status).toBe(409);
    const noCard = await owner.post(`/admin/promotions/${id}/start`, { expectedVersion: edited.body["version"] });
    expect(noCard.status).toBe(400);
    expect(noCard.body["reason"]).toBe("card_required");
    const live = promotion({ audience: "picked", pickedRiderIds: [rider.id, other.id], percentOff: 30, cardId: PLACEHOLDER_CARD_ID });
    const carded = await owner.put(`/admin/promotions/${id}`, { expectedVersion: edited.body["version"], promotion: { ...live, designs: [{ mediaId: "med_1", descriptions: { en: "One" } }] } });
    expect(carded.body).toMatchObject({ cardId: PLACEHOLDER_CARD_ID, card: { cardId: PLACEHOLDER_CARD_ID, name: "Placeholder" } });
    const start = await owner.post(`/admin/promotions/${id}/start`, { expectedVersion: carded.body["version"] });
    expect(start.status).toBe(200);
    const locked = await owner.put(`/admin/promotions/${id}`, { expectedVersion: start.body["version"], promotion: { ...live, percentOff: 50, capMinor: 9000 } });
    expect(locked.status).toBe(409);
    expect(locked.body["reason"]).toBe("promotion_locked_field");
    const words = await owner.put(`/admin/promotions/${id}`, { expectedVersion: start.body["version"], promotion: { ...live, names: { sv: "Ny", en: "New", fr: "Nouveau" }, endsLocal: "2026-12-15T00:00", designs: [] } });
    expect(words.status, JSON.stringify(words.body)).toBe(200);
    // The design left out is kept (its counters are results), switched off.
    expect(words.body).toMatchObject({ names: { en: "New" }, endsLocal: "2026-12-15T00:00", percentOff: 30, designs: [{ mediaId: "med_1", enabled: false }] });
    const budget = await owner.put(`/admin/promotions/${id}/budget`, { expectedVersion: words.body["version"], budgetMinor: 250000 });
    expect(budget.body).toMatchObject({ budget: { amountMinor: 250000, currency: "SEK" } });
    const end = await owner.post(`/admin/promotions/${id}/end`, { expectedVersion: budget.body["version"] });
    expect(end.body).toMatchObject({ status: "ended" });
    expect((await owner.put(`/admin/promotions/${id}`, { expectedVersion: end.body["version"], promotion: live })).body["reason"]).toBe("promotion_ended");
    expect((await owner.get("/admin/promotions/prm_none")).status).toBe(404);
  });

  it("list_pages_newest_first and roles: support reads, cannot write", async () => {
    const all = await owner.get("/admin/promotions?limit=2");
    expect(all.body["promotions"]).toHaveLength(2);
    expect(typeof all.body["nextCursor"]).toBe("string");
    const next = await owner.get(`/admin/promotions?limit=200&cursor=${encodeURIComponent(all.body["nextCursor"])}`);
    expect(next.body["nextCursor"]).toBeNull();
    const ids = [...all.body["promotions"], ...next.body["promotions"]].map((p: Json) => p["promotionId"]);
    expect(new Set(ids).size).toBe(ids.length);
    const times = [...all.body["promotions"], ...next.body["promotions"]].map((p: Json) => p["createdAt"]);
    expect([...times].sort().reverse()).toEqual(times);
    expect((await rider.get("/admin/promotions")).status).toBe(403);
  });

  it("sweep_ends_a_promotion_past_its_end", async () => {
    const p = await started({ endsLocal: "2026-10-28T00:00" });
    const later = new Date("2026-10-28T12:00:00Z");
    expect((await row(p["promotionId"])).status).toBe("running");
    await sim.db.transaction().execute((trx) => sweepPromotions(trx, later));
    expect((await row(p["promotionId"])).status).toBe("ended");
    expect((await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0]["appliedDiscount"]?.["id"]).not.toBe(p["promotionId"]);
  });
});

describe("the country switch is saved with its rule", () => {
  it("promotions_need_movera_credit: ON is refused where the credit is off; both ON is saved", async () => {
    const refused = await sim.publish(owner, "country_rules", "FR", (d) => ({ ...d, promotions: { enabled: true }, moveraCredit: { enabled: false } })).catch((e: Error) => e.message);
    expect(String(refused)).toContain("promotions_need_movera_credit");
    const shape = await sim.publish(owner, "country_rules", "FR", (d) => ({ ...d, promotions: { enabled: true, extra: 1 }, moveraCredit: { enabled: true } })).catch((e: Error) => e.message);
    expect(String(shape)).toContain("promotions_setting_invalid");
  });
});

describe("the Home card library", () => {
  const upload = (bytes: Buffer, fields: Record<string, string>, type = "image/png") => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    form.append("file", new Blob([new Uint8Array(bytes)], { type }), "card.png");
    return fetch(`${sim.base}/admin/promotions/cards`, { method: "POST", headers: { authorization: `Bearer ${owner.token}`, "idempotency-key": `card-key-${Math.random().toString(36).slice(2).padEnd(12, "0")}` }, body: form });
  };
  const words = { name: "Winter", altSv: "Vinterkort", altEn: "Winter card", altFr: "Carte d'hiver" };

  it("upload_checks_bytes_size_and_words; a good card is listed, used and archived (never deleted)", async () => {
    const good = placeholderPng();
    const wrongSize = Buffer.from(good);
    wrongSize.writeUInt32BE(400, 16);
    for (const [bytes, fields, reason] of [
      [Buffer.from("not a picture at all, just text bytes ....."), words, "card_image_bad_type"],
      [wrongSize, words, "card_image_wrong_size"],
      [Buffer.concat([good, Buffer.alloc(401 * 1024)]), words, "card_image_too_big"],
      [good, { ...words, altFr: "" }, "card_alt_required"],
      [good, { ...words, name: " " }, "card_name_required"],
    ] as const) {
      const res = await upload(bytes, fields);
      expect(res.status, reason).toBe(400);
      expect(((await res.json()) as Json)["reason"]).toBe(reason);
    }
    const made = await upload(good, words);
    expect(made.status).toBe(201);
    const card = (await made.json()) as Json;
    expect(card).toMatchObject({ name: "Winter", alt: { sv: "Vinterkort", en: "Winter card", fr: "Carte d'hiver" }, image: { width: 360, height: 300, mediaType: "image/png", byteSize: good.length }, builtIn: false, archived: false });
    expect(card["image"]["urls"]["3x"]).toMatch(/^\/api\/v1\/promotions\/cards\/pcd_[A-Za-z0-9]+\/[0-9a-f]{16}\.png$/);
    expect((await owner.get("/admin/promotions/cards")).body["cards"].map((c: Json) => c["cardId"])).toEqual([PLACEHOLDER_CARD_ID, card["cardId"]]);
    const archived = await owner.put(`/admin/promotions/cards/${card["cardId"]}`, { archived: true });
    expect(archived.body).toMatchObject({ archived: true, name: "Winter" });
    expect((await owner.get("/admin/promotions/cards")).body["cards"]).toHaveLength(1);
    expect((await owner.get("/admin/promotions/cards?includeArchived=true")).body["cards"]).toHaveLength(2);
    // An archived or unknown card cannot be put on a promotion.
    for (const cardId of [card["cardId"], "pcd_none"]) {
      const res = await owner.post("/admin/promotions", promotion({ cardId }));
      expect(res.status).toBe(400);
      expect(res.body["reason"]).toBe("card_not_found");
    }
    expect((await fetch(`${sim.base}/promotions/cards/${card["cardId"]}/0000000000000000.png`)).status).toBe(404);
  });
});

describe("owner rule 2026-12-11: the discount is never more than Movera's commission on the ride", () => {
  it("commission_caps_quote_board_and_finish: a 100 % promotion gives exactly the commission; Movera's net is 0, never below", async () => {
    await setSwitches(true, true);
    const third = await sim.rider(2);
    const big = await started({ percentOff: 100, capMinor: 10_000_000, budgetMinor: 100_000_000, audience: "picked", pickedRiderIds: [third.id] });
    const quotes = await third.quote({ categoryIds: ["economy"] });
    const quote = quotes.body["quotes"][0] as Json;
    const stored = await sim.db.selectFrom("quotes").select(["total_minor", "driver_earnings_minor"]).where("quote_id", "=", quote["quoteId"]).executeTakeFirstOrThrow();
    const commission = Number(stored.total_minor) - Number(stored.driver_earnings_minor);
    expect(commission).toBeGreaterThan(0);
    expect(commission).toBeLessThan(Number(stored.total_minor));
    expect(quote["appliedDiscount"]).toMatchObject({ id: big["promotionId"], amount: { amountMinor: commission, currency: "SEK" }, percentOff: 100 });
    const { tripId } = await bookAndAccept(sim, third, driver);
    const boarded = await drive(driver, tripId, "rider_onboard");
    const atBoard = await sim.db.selectFrom("trips").select(["commission_minor", "movera_credit_minor"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect(Number(atBoard.movera_credit_minor)).toBeLessThanOrEqual(Number(atBoard.commission_minor));
    expect(boarded["moveraCredit"]["amountMinor"]).toBe(Number(atBoard.movera_credit_minor));
    await drive(driver, tripId, "in_trip");
    await finish(tripId);
    const trip = await sim.db.selectFrom("trips").select(["fare_minor", "cash_collected_minor", "commission_minor", "movera_credit_minor", "driver_earnings_minor"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    const credit = Number(trip.movera_credit_minor);
    expect(credit).toBeGreaterThan(0);
    expect(credit).toBeLessThanOrEqual(Number(trip.commission_minor));
    expect(Number(trip.cash_collected_minor) + credit).toBe(Number(trip.fare_minor));
    expect(await credits(tripId)).toEqual([credit]);
    expect(await holds(tripId)).toEqual([{ state: "counted", amount_minor: String(credit), release_reason: null }]);
  });
});

describe("the discount line stays on the trip through changes before boarding", () => {
  it("upgrade_while_searching_keeps_discount: same % and cap on the new price, hold and budget follow; the answer carries the line", async () => {
    await setSwitches(true, true);
    // No driver of the new category is asked for: the trip stays searching through the test.
    const fresh = await sim.rider(2);
    const p = await started({ percentOff: 10, capMinor: 100_000, budgetMinor: 100_000_000, audience: "picked", pickedRiderIds: [fresh.id], names: { sv: "Tio", en: "Ten", fr: "Dix" }, endsLocal: "2026-11-29T00:00" });
    const { tripId, quote } = await fresh.book({ categoryId: "economy" });
    const first = quote["appliedDiscount"]["amount"]["amountMinor"] as number;
    expect(quote["appliedDiscount"]["id"]).toBe(p["promotionId"]);
    await sim.advance(121);
    const up = await fresh.post(`/trips/${tripId}/upgrade-quote`, {});
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    const res = await fresh.command(tripId, "upgrade", { upgradeQuoteId: up.body["upgradeQuoteId"] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body["fare"]).toEqual(up.body["fare"]);
    const line = discountOf(res.body);
    expect(line).toHaveLength(1);
    const now = -(line[0]!["amount"]["amountMinor"] as number);
    expect(now).toBeGreaterThan(first);
    const ridePart = (res.body["fareLines"] as Json[]).filter((l) => ["base", "distance", "time", "minimum_adjust", "surge"].includes(l["code"])).reduce((a, l) => a + l["amount"]["amountMinor"], 0);
    expect(now).toBe(Math.floor((ridePart * 10 + 50) / 100));
    expect(await holds(tripId)).toEqual([{ state: "held", amount_minor: String(now), release_reason: null }]);
    expect((await row(p["promotionId"])).held_minor).toBe(String(now));
    const cancel = await fresh.command(tripId, "cancel", { reasonCode: "plans_changed" });
    expect(cancel.status).toBe(200);
    expect(discountOf(cancel.body).length).toBeLessThanOrEqual(1);
    expect((await row(p["promotionId"])).held_minor).toBe("0");
  });
});

describe("owner HARD rule 2026-12-11: a rider is never in two promotions at the same time", () => {
  const slotOf = async (riderId: string) => (await sql<{ promotion_id: string }>`SELECT promotion_id FROM promotion_rider_slots WHERE rider_id = ${riderId} AND released_at IS NULL`.execute(sim.db)).rows.map((r) => r.promotion_id);
  const enrolledIn = async (riderId: string, promotionId: string) => (await sql`SELECT 1 FROM promotion_enrolments WHERE rider_id = ${riderId} AND promotion_id = ${promotionId} AND state = 'enrolled'`.execute(sim.db)).rows.length === 1;
  const startOf = (p: Json) => owner.post(`/admin/promotions/${p["promotionId"]}/start`, { expectedVersion: p["version"] });
  const endOf = async (id: string) => {
    const p = await owner.get(`/admin/promotions/${id}`);
    const res = await owner.post(`/admin/promotions/${id}/end`, { expectedVersion: p.body["version"] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };
  const discountOfQuote = async (who: Rider) => ((await who.quote({ categoryIds: ["economy"] })).body["quotes"][0] as Json)["appliedDiscount"] as Json | undefined;

  it("hold_then_handover_on_end: a second promotion is saved AND started; shared riders stay on the first and move by themselves when it ends", async () => {
    await setSwitches(true, true);
    const third = await sim.rider(2);
    const a = await started({ audience: "picked", pickedRiderIds: [rider.id, other.id], percentOff: 10, names: { sv: "A", en: "Alpha", fr: "A" } });
    // Both riders look once: Alpha holds them.
    expect(await discountOfQuote(rider)).toMatchObject({ id: a["promotionId"] });
    expect(await discountOfQuote(other)).toMatchObject({ id: a["promotionId"] });
    // Beta includes `other` (held by Alpha) and `third` (free). Nothing is refused: saved and started.
    const draft = await owner.post("/admin/promotions", promotion({ cardId: PLACEHOLDER_CARD_ID, audience: "picked", pickedRiderIds: [other.id, third.id], percentOff: 30, names: { sv: "B", en: "Beta", fr: "B" } }));
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const b = await startOf(draft.body);
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    expect(b.body).toMatchObject({ status: "running" });
    // The admin's warning: who is held, by which promotion.
    const warning = await owner.get(`/admin/promotions/${b.body["promotionId"]}/held-riders`);
    expect(warning.status).toBe(200);
    expect(warning.body).toEqual({ promotionId: b.body["promotionId"], heldBy: [{ promotionId: a["promotionId"], name: "Alpha", riders: 1, riderIds: [other.id] }] });
    // While Alpha holds him, Beta does not apply to `other` (its 30 % is better, and still he keeps Alpha's 10 %).
    expect(await discountOfQuote(other)).toMatchObject({ id: a["promotionId"], percentOff: 10 });
    expect(await enrolledIn(other.id, b.body["promotionId"])).toBe(false);
    expect(await slotOf(other.id)).toEqual([a["promotionId"]]);
    // His Home tab shows Alpha (or nothing while his zone is not known), never Beta.
    expect((await other.get("/rider/promotions/active")).body["promotion"]?.["id"] ?? a["promotionId"]).toBe(a["promotionId"]);
    // The free rider of Beta gets Beta.
    expect(await discountOfQuote(third)).toMatchObject({ id: b.body["promotionId"], percentOff: 30 });
    // Alpha ENDS (admin End): `other` moves to Beta at once, with no look of his own. `rider` is not in Beta's audience: free.
    await endOf(a["promotionId"]);
    expect(await slotOf(other.id)).toEqual([b.body["promotionId"]]);
    expect(await enrolledIn(other.id, b.body["promotionId"])).toBe(true);
    expect(await slotOf(rider.id)).toEqual([]);
    expect(await enrolledIn(rider.id, b.body["promotionId"])).toBe(false);
    expect(await discountOfQuote(other)).toMatchObject({ id: b.body["promotionId"], percentOff: 30 });
    expect(await discountOfQuote(rider)).toBeUndefined();
    // Never two at once, at any point: at most one open slot a rider.
    const double = await sql<{ rider_id: string }>`SELECT rider_id FROM promotion_rider_slots WHERE released_at IS NULL GROUP BY country, rider_id HAVING count(*) > 1`.execute(sim.db);
    expect(double.rows).toEqual([]);
  });

  it("handover_only_while_the_other_is_running, and by the 5-minute job when a promotion passes its end date", async () => {
    const a = await started({ audience: "picked", pickedRiderIds: [rider.id, other.id], names: { sv: "A2", en: "Alpha2", fr: "A2" }, endsLocal: "2026-11-20T00:00" });
    expect(await discountOfQuote(rider)).toMatchObject({ id: a["promotionId"] });
    expect(await discountOfQuote(other)).toMatchObject({ id: a["promotionId"] });
    const pausedDraft = await owner.post("/admin/promotions", promotion({ cardId: PLACEHOLDER_CARD_ID, audience: "picked", pickedRiderIds: [rider.id], names: { sv: "P", en: "Paused", fr: "P" } }));
    const paused = await startOf(pausedDraft.body);
    const nowPaused = await owner.post(`/admin/promotions/${paused.body["promotionId"]}/pause`, { expectedVersion: paused.body["version"] });
    expect(nowPaused.body).toMatchObject({ status: "paused" });
    const runningDraft = await owner.post("/admin/promotions", promotion({ cardId: PLACEHOLDER_CARD_ID, audience: "picked", pickedRiderIds: [other.id], names: { sv: "R", en: "Running", fr: "R" } }));
    const running = await startOf(runningDraft.body);
    expect(running.status).toBe(200);
    // Alpha2 passes its end date: the job ends it and hands its riders over. `rider`'s only other promotion is PAUSED: he
    // is not moved (free). `other`'s is running: moved.
    const afterEnd = new Date("2026-11-20T09:00:00Z");
    await sim.db.transaction().execute((trx) => sweepPromotions(trx, afterEnd));
    expect((await row(a["promotionId"])).status).toBe("ended");
    expect(await slotOf(other.id)).toEqual([running.body["promotionId"]]);
    expect(await slotOf(rider.id)).toEqual([]);
    expect(await enrolledIn(rider.id, paused.body["promotionId"])).toBe(false);
    // A second run moves nobody again (each freed rider is looked at once).
    expect(await sim.db.transaction().execute((trx) => sweepPromotions(trx, afterEnd))).toBe(0);
    // When the paused one runs again, `rider` joins it at his next look.
    const again = await owner.post(`/admin/promotions/${paused.body["promotionId"]}/start`, { expectedVersion: nowPaused.body["version"] });
    expect(again.body).toMatchObject({ status: "running" });
    expect(await discountOfQuote(rider)).toMatchObject({ id: paused.body["promotionId"] });
    expect(await slotOf(rider.id)).toEqual([paused.body["promotionId"]]);
  });

  it("held_riders_never_lists_zero: a promotion that shares nobody (an empty group, no common rider) gives no line, never \"0 riders\"", async () => {
    const a = await started({ audience: "picked", pickedRiderIds: [rider.id], names: { sv: "Z", en: "Zero", fr: "Z" } });
    const everyone = await owner.post("/admin/promotions", promotion({ cardId: PLACEHOLDER_CARD_ID, audience: "everyone", names: { sv: "Alla", en: "All", fr: "Tous" } }));
    expect(everyone.status, JSON.stringify(everyone.body)).toBe(201);
    const heldOf = async () => (await owner.get(`/admin/promotions/${everyone.body["promotionId"]}/held-riders`)).body;
    // Everyone against a picked promotion with one rider: one line.
    expect(await heldOf()).toEqual({ promotionId: everyone.body["promotionId"], heldBy: [{ promotionId: a["promotionId"], name: "Zero", riders: 1, riderIds: [rider.id] }] });
    // The running one becomes a group with no members yet: everyone shares nobody with it, so no line.
    await sql`UPDATE promotions SET audience = 'group', group_id = 'grp_empty', picked_rider_ids = '{}' WHERE promotion_id = ${a["promotionId"]}`.execute(sim.db);
    expect(await heldOf()).toEqual({ promotionId: everyone.body["promotionId"], heldBy: [] });
    // The same empty group on both sides: no line either.
    const { overlapsOf } = await import("../../src/promotions/overlap.js");
    expect(await overlapsOf(sim.db, { country: "SE", audience: "group", group_id: "grp_empty", picked_rider_ids: [] }, null)).toEqual([]);
    // Picked riders with no rider in common: no line.
    await sql`UPDATE promotions SET audience = 'picked', group_id = NULL, picked_rider_ids = ${[rider.id]} WHERE promotion_id = ${a["promotionId"]}`.execute(sim.db);
    expect(await overlapsOf(sim.db, { country: "SE", audience: "picked", group_id: null, picked_rider_ids: [other.id] }, null)).toEqual([]);
  });

  it("database_rule_one_open_slot_per_rider: two running promotions that share a rider (made past the admin check) give him ONE", async () => {
    await endOthers();
    const { createPromotion, commandPromotion } = await import("../../src/promotions/admin.js");
    const { sqlGroups } = await import("../../src/promotions/groupsAdapter.js");
    const who = { subjectId: owner.id, role: "super" };
    const input = (percentOff: number) => ({ ...(promotion({ cardId: PLACEHOLDER_CARD_ID, audience: "picked", pickedRiderIds: [rider.id], percentOff }) as object) }) as never;
    const ids: string[] = [];
    // The engine's own functions, without the route's overlap check: what the database must still stop.
    // The second one is for LATER dates on purpose: STRICT means no enrolment ahead either.
    const nextInput = { ...(promotion({ cardId: PLACEHOLDER_CARD_ID, audience: "picked", pickedRiderIds: [rider.id], percentOff: 50, startsLocal: "2026-10-28T00:00", endsLocal: "2026-11-30T00:00" }) as object) } as never;
    const nextId = await sim.db.transaction().execute(async (trx) => {
      const p = await createPromotion(trx, who, nextInput, sim.clock.now);
      await commandPromotion(trx, who, sqlGroups(trx), p.promotion_id, "start", p.version, sim.clock.now);
      return p.promotion_id;
    });
    for (const percent of [10, 30]) {
      ids.push(await sim.db.transaction().execute(async (trx) => {
        const p = await createPromotion(trx, who, input(percent), sim.clock.now);
        await commandPromotion(trx, who, sqlGroups(trx), p.promotion_id, "start", p.version, sim.clock.now);
        return p.promotion_id;
      }));
    }
    const quote = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0] as Json;
    // The first promotion he qualified for holds him; the better 30 % one cannot take him as well.
    expect(quote["appliedDiscount"]).toMatchObject({ id: ids[0], percentOff: 10 });
    const enrolled = await sql<{ promotion_id: string }>`SELECT promotion_id FROM promotion_enrolments WHERE rider_id = ${rider.id} AND promotion_id IN (${sql.join(ids)})`.execute(sim.db);
    expect(enrolled.rows.map((r) => r.promotion_id)).toEqual([ids[0]]);
    const open = await sql<{ promotion_id: string }>`SELECT promotion_id FROM promotion_rider_slots WHERE rider_id = ${rider.id} AND released_at IS NULL`.execute(sim.db);
    expect(open.rows).toEqual([{ promotion_id: ids[0] }]);
    // The unique index itself: a second open slot for the same rider and country is refused by the database.
    await expect(sql`INSERT INTO promotion_rider_slots (slot_id, country, rider_id, promotion_id) VALUES ('psl_test_second', 'SE', ${rider.id}, ${ids[1]})`.execute(sim.db)).rejects.toMatchObject({ constraint: "promotion_rider_slots_one_open" });
    expect((await rider.get("/rider/promotions/active")).body["promotion"]).toMatchObject({ id: ids[0] });
    // A ride booked for a day inside the LATER promotion's dates: he is still in the first one, so no enrolment ahead.
    const booked = await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: "2026-10-29T10:00:00Z" });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    expect(booked.body["quotes"][0]["appliedDiscount"]?.["id"]).not.toBe(nextId);
    expect((await sql<{ n: string }>`SELECT count(*) AS n FROM promotion_enrolments WHERE rider_id = ${rider.id} AND promotion_id = ${nextId}`.execute(sim.db)).rows[0]!.n).toBe("0");
    // The hook for rider groups (#377): a group whose promotion is running may not take a rider another promotion holds.
    const { ridersHeldByAnotherPromotion } = await import("../../src/promotions/overlap.js");
    await sql`UPDATE promotions SET audience = 'group', group_id = 'grp_hook' WHERE promotion_id = ${ids[1]}`.execute(sim.db);
    expect(await ridersHeldByAnotherPromotion(sim.db, "grp_hook", [rider.id, "rdr_free"])).toEqual([{ riderId: rider.id, promotionId: ids[0], groupPromotionId: ids[1] }]);
    await sql`UPDATE promotions SET audience = 'picked', group_id = NULL WHERE promotion_id = ${ids[1]}`.execute(sim.db);
    // The first one ends: the rider is free, and the other promotion takes him at his next look.
    const first = await owner.get(`/admin/promotions/${ids[0]}`);
    expect((await owner.post(`/admin/promotions/${ids[0]}/end`, { expectedVersion: first.body["version"] })).status).toBe(200);
    const next = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0] as Json;
    expect(next["appliedDiscount"]).toMatchObject({ id: ids[1], percentOff: 30 });
  });

  it("rides_used_up_hands_over: the paid end of his LAST ride frees his slot at once; the oldest running promotion with him takes him (and the sweep does it too)", async () => {
    await setSwitches(true, true);
    const used = await sim.rider(2);
    const a = await started({ audience: "picked", pickedRiderIds: [used.id], ridesPerRider: 1, percentOff: 10, names: { sv: "U", en: "Used", fr: "U" } });
    expect(await discountOfQuote(used)).toMatchObject({ id: a["promotionId"] });
    const draft = await owner.post("/admin/promotions", promotion({ cardId: PLACEHOLDER_CARD_ID, audience: "picked", pickedRiderIds: [used.id], percentOff: 30, names: { sv: "N", en: "Next", fr: "N" } }));
    const b = await startOf(draft.body);
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    expect(await slotOf(used.id)).toEqual([a["promotionId"]]);
    // His one ride of Used, paid: Used is done for him (still running for others) and Next takes him at that moment.
    const { tripId } = await bookAndAccept(sim, used, driver);
    await drive(driver, tripId, "rider_onboard");
    await drive(driver, tripId, "in_trip");
    await finish(tripId);
    expect(await holds(tripId)).toMatchObject([{ state: "counted" }]);
    expect((await row(a["promotionId"])).status).toBe("running");
    expect(await slotOf(used.id)).toEqual([b.body["promotionId"]]);
    expect(await enrolledIn(used.id, b.body["promotionId"])).toBe(true);
    expect(await discountOfQuote(used)).toMatchObject({ id: b.body["promotionId"], percentOff: 30 });
    // The sweep is the safety net: a used-up slot left open (a missed hand-over) is freed and handed over by the job.
    await sql`UPDATE promotion_rider_slots SET released_at = ${sim.clock.now}, handed_at = ${sim.clock.now} WHERE promotion_id = ${b.body["promotionId"]} AND rider_id = ${used.id} AND released_at IS NULL`.execute(sim.db);
    await sql`DELETE FROM promotion_enrolments WHERE promotion_id = ${b.body["promotionId"]} AND rider_id = ${used.id}`.execute(sim.db);
    await sql`UPDATE promotion_rider_slots SET released_at = NULL, handed_at = NULL WHERE slot_id = (SELECT slot_id FROM promotion_rider_slots WHERE promotion_id = ${a["promotionId"]} AND rider_id = ${used.id} ORDER BY taken_at DESC LIMIT 1)`.execute(sim.db);
    expect(await slotOf(used.id)).toEqual([a["promotionId"]]);
    await sim.db.transaction().execute((trx) => sweepPromotions(trx, sim.clock.now));
    expect(await slotOf(used.id)).toEqual([b.body["promotionId"]]);
    expect(await enrolledIn(used.id, b.body["promotionId"])).toBe(true);
  });

  it("held_riders_lists_only_older: the newer promotion is told the older one holds the shared rider, never the other way round", async () => {
    await setSwitches(true, true);
    const a = await started({ audience: "picked", pickedRiderIds: [rider.id], names: { sv: "Ä", en: "Older", fr: "A" } });
    const draft = await owner.post("/admin/promotions", promotion({ cardId: PLACEHOLDER_CARD_ID, audience: "picked", pickedRiderIds: [rider.id], names: { sv: "Y", en: "Newer", fr: "N" } }));
    const b = await startOf(draft.body);
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    const heldOf = async (id: string) => (await owner.get(`/admin/promotions/${id}/held-riders`)).body;
    expect(await heldOf(b.body["promotionId"])).toEqual({ promotionId: b.body["promotionId"], heldBy: [{ promotionId: a["promotionId"], name: "Older", riders: 1, riderIds: [rider.id] }] });
    expect(await heldOf(a["promotionId"])).toEqual({ promotionId: a["promotionId"], heldBy: [] });
  });

  it("handover_full_waits_there: the oldest running promotion with him is full, so he waits on ITS list and no newer promotion takes him", async () => {
    await setSwitches(true, true);
    const third = await sim.rider(2);
    const a = await started({ audience: "picked", pickedRiderIds: [other.id], names: { sv: "A", en: "Alpha", fr: "A" } });
    expect(await discountOfQuote(other)).toMatchObject({ id: a["promotionId"] });
    const full = await startOf((await owner.post("/admin/promotions", promotion({ cardId: PLACEHOLDER_CARD_ID, audience: "everyone", maxRiders: 1, names: { sv: "F", en: "Full", fr: "F" } }))).body);
    expect(full.status, JSON.stringify(full.body)).toBe(200);
    const roomy = await startOf((await owner.post("/admin/promotions", promotion({ cardId: PLACEHOLDER_CARD_ID, audience: "everyone", names: { sv: "R", en: "Roomy", fr: "R" } }))).body);
    expect(roomy.status, JSON.stringify(roomy.body)).toBe(200);
    // `third` takes Full's only place.
    expect(await discountOfQuote(third)).toMatchObject({ id: full.body["promotionId"] });
    await endOf(a["promotionId"]);
    // Full (the oldest running one with him) is full: he waits there; Roomy (newer, with room) does not take him.
    expect(await slotOf(other.id)).toEqual([]);
    const waiting = await sql<{ promotion_id: string }>`SELECT promotion_id FROM promotion_enrolments WHERE rider_id = ${other.id} AND state = 'waiting'`.execute(sim.db);
    expect(waiting.rows.map((r) => r.promotion_id)).toEqual([full.body["promotionId"]]);
    expect(await enrolledIn(other.id, roomy.body["promotionId"])).toBe(false);
    // Also at his own look: no discount from Roomy while he waits on Full.
    expect(await discountOfQuote(other)).toBeUndefined();
    expect(await slotOf(other.id)).toEqual([]);
  });
});

describe("rider groups (0.18.210) as a promotion's audience: real groups, nothing refused", () => {
  const discountOfQuote = async (who: Rider) => ((await who.quote({ categoryIds: ["economy"] })).body["quotes"][0] as Json)["appliedDiscount"] as Json | undefined;
  const slotOf = async (riderId: string) => (await sql<{ promotion_id: string }>`SELECT promotion_id FROM promotion_rider_slots WHERE rider_id = ${riderId} AND released_at IS NULL`.execute(sim.db)).rows.map((r) => r.promotion_id);
  const uses = async (groupId: string) => (await sql<{ promotion_id: string; active: boolean }>`SELECT promotion_id, active FROM rider_group_uses WHERE group_id = ${groupId}`.execute(sim.db)).rows;
  const recountState = async (groupId: string) => (await sql<{ recount_state: string }>`SELECT recount_state FROM rider_groups WHERE group_id = ${groupId}`.execute(sim.db)).rows[0]!.recount_state;
  const rate = (riderId: string, sum: number) => sql`UPDATE riders SET rating_sum = ${sum}, rating_count = 10 WHERE rider_id = ${riderId}`.execute(sim.db);
  const endOf = async (id: string) => {
    const p = await owner.get(`/admin/promotions/${id}`);
    const res = await owner.post(`/admin/promotions/${id}/end`, { expectedVersion: p.body["version"] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };
  /** A group of the riders rated 4.5 or more, counted once (the recount the timer would run). */
  async function topRated(name: string): Promise<string> {
    const made = await owner.post("/admin/rider-groups", { name, country: "SE", rules: [{ key: "rating", op: "gte", value: 4.5 }] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    await runRecount(sim.db, sim.clock.now);
    return made.body["groupId"] as string;
  }

  it("group_member_gets_the_discount_non_member_not; start marks the use and asks a recount; a new member gets it at his next quote; End marks the use inactive", async () => {
    await setSwitches(true, true);
    await endOthers();
    await rate(rider.id, 49);
    await rate(other.id, 30);
    const groupId = await topRated("Top rated");
    const read = await owner.get(`/admin/rider-groups/${groupId}`);
    expect(read.body).toMatchObject({ members: 1, usedBy: [], heldByPromotions: [] });
    const g = await started({ audience: "group", groupId, names: { sv: "G", en: "Gold", fr: "G" } });
    expect(await uses(groupId)).toEqual([{ promotion_id: g["promotionId"], active: true }]);
    expect(await recountState(groupId)).toBe("requested");
    await runRecount(sim.db, sim.clock.now);
    expect(await discountOfQuote(rider)).toMatchObject({ id: g["promotionId"] });
    expect(await discountOfQuote(other)).toBeUndefined();
    // `other` becomes a member at the next recount, and gets the discount at his next quote.
    await rate(other.id, 48);
    await sql`UPDATE rider_groups SET recount_state = 'requested' WHERE group_id = ${groupId} AND recount_state = 'idle'`.execute(sim.db);
    await runRecount(sim.db, sim.clock.now);
    expect(await discountOfQuote(other)).toMatchObject({ id: g["promotionId"] });
    // While a running promotion uses the group its rules are locked (409 group_in_use, with the name).
    const group = await owner.get(`/admin/rider-groups/${groupId}`);
    const locked = await owner.put(`/admin/rider-groups/${groupId}`, { expectedVersion: group.body["version"], rules: [{ key: "rating", op: "gte", value: 4 }] });
    expect(locked.status).toBe(409);
    expect(locked.body).toMatchObject({ reason: "group_in_use", details: ["Gold"] });
    await endOf(g["promotionId"]);
    expect(await uses(groupId)).toEqual([{ promotion_id: g["promotionId"], active: false }]);
    expect((await owner.put(`/admin/rider-groups/${groupId}`, { expectedVersion: group.body["version"], rules: [{ key: "rating", op: "gte", value: 4 }] })).status).toBe(200);
  });

  it("held_member_handed_over: the group shows heldByPromotions and held-riders counts the group's members; the held member joins when his promotion ends", async () => {
    await setSwitches(true, true);
    await endOthers();
    const third = await sim.rider(2);
    const a = await started({ audience: "picked", pickedRiderIds: [third.id], names: { sv: "A", en: "Alpha", fr: "A" } });
    expect(await discountOfQuote(third)).toMatchObject({ id: a["promotionId"] });
    await rate(rider.id, 49);
    await rate(other.id, 30);
    await rate(third.id, 50);
    const groupId = await topRated("Top rated 2");
    // Nothing is refused: the group's promotion is saved and started although Alpha holds `third`.
    const draft = await owner.post("/admin/promotions", promotion({ cardId: PLACEHOLDER_CARD_ID, audience: "group", groupId, percentOff: 30, names: { sv: "G2", en: "Gold2", fr: "G2" } }));
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const g = await owner.post(`/admin/promotions/${draft.body["promotionId"]}/start`, { expectedVersion: draft.body["version"] });
    expect(g.status, JSON.stringify(g.body)).toBe(200);
    await runRecount(sim.db, sim.clock.now);
    expect(await discountOfQuote(rider)).toMatchObject({ id: g.body["promotionId"] });
    // The group detail: one other promotion holds one of its members (counts only, no rider ids).
    const detail = await owner.get(`/admin/rider-groups/${groupId}`);
    expect(detail.body["heldByPromotions"]).toEqual([{ promotionId: a["promotionId"], name: "Alpha", riders: 1 }]);
    expect(JSON.stringify(detail.body["heldByPromotions"])).not.toContain(third.id);
    // The promotion side counts the group's members the same way.
    const held = await owner.get(`/admin/promotions/${g.body["promotionId"]}/held-riders`);
    expect(held.body).toMatchObject({ heldBy: [{ promotionId: a["promotionId"], name: "Alpha", riders: 1 }] });
    expect(await discountOfQuote(third)).toMatchObject({ id: a["promotionId"] });
    // Alpha ends: `third` is handed over to the group's promotion at once.
    await endOf(a["promotionId"]);
    expect(await slotOf(third.id)).toEqual([g.body["promotionId"]]);
    expect(await discountOfQuote(third)).toMatchObject({ id: g.body["promotionId"], percentOff: 30 });
    expect((await owner.get(`/admin/rider-groups/${groupId}`)).body["heldByPromotions"]).toEqual([]);
    await endOf(g.body["promotionId"]);
  });
});

describe("Fable (taximeter x promotions): a promotion discount is the Movera part of the taximeter split, end to end", () => {
  /** Both switches and the taximeter line ON in SE (the country standard), as the taximeter tests write them. */
  async function taximeterLine(on: boolean) {
    const document = JSON.stringify({ promotions: { enabled: true }, moveraCredit: { enabled: true, ...(on ? { taximeterLine: { enabled: true } } : {}) } });
    await sql`
      INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by) VALUES ('country_rules', 'standard-SE', 1, ${document}, now(), NULL)
      ON CONFLICT (doc, zone_id) DO UPDATE SET document = config_live.document || ${document}::jsonb`.execute(sim.db);
    forgetLiveDocuments();
  }

  it("promotion_discount_taximeter_split: discount held at booking → taximeter line kept at accept → collect + Movera part = fare at the paid end", async () => {
    await taximeterLine(true);
    try {
      const who = await sim.rider(2);
      const p = await started({ audience: "picked", pickedRiderIds: [who.id], percentOff: 20, names: { sv: "T", en: "Taxi", fr: "T" } });
      // Booking: the promotion's discount is held and put on the trip as a Movera discount line.
      const { tripId, quote } = await bookAndAccept(sim, who, driver);
      const discount = (quote["appliedDiscount"] as Json)["amount"]["amountMinor"] as number;
      expect(quote["appliedDiscount"]).toMatchObject({ source: "promotion", id: p["promotionId"], paidBy: "movera" });
      expect(discount).toBeGreaterThan(0);
      expect(await holds(tripId)).toEqual([{ state: "held", amount_minor: String(discount), release_reason: null }]);
      // Accept: the taximeter line is read once and kept on the trip; the driver sees the split from now on.
      const accepted = await sim.db.selectFrom("trips").select(["taximeter_line", "fare_minor"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
      expect(accepted.taximeter_line).toBe(true);
      const fare = Number(accepted.fare_minor);
      expect((await driver.trip(tripId))["taximeter"]).toMatchObject({ fixedPrice: { amountMinor: fare, currency: "SEK" }, collectFromRider: { amountMinor: fare - discount }, moveraPart: { amountMinor: discount }, final: false });
      // The rider's view never carries it (driver view only).
      expect(await who.trip(tripId)).not.toHaveProperty("taximeter");
      // Board and ride: the Movera part is what Movera credits; at the paid end the split is final and adds up.
      await drive(driver, tripId, "rider_onboard");
      await drive(driver, tripId, "in_trip");
      const done = await finish(tripId);
      const credit = (done["moveraCredit"] as Json)["amountMinor"] as number;
      expect(credit).toBeGreaterThan(0);
      expect(credit).toBeLessThanOrEqual(discount);
      const end = await sim.db.selectFrom("trips").select(["fare_minor", "cash_collected_minor", "movera_credit_minor", "wallet_applied_minor"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
      const tax = (await driver.trip(tripId))["taximeter"] as Json;
      expect(tax).toMatchObject({ final: true, fixedPrice: { amountMinor: Number(end.fare_minor) }, moveraPart: { amountMinor: credit }, collectFromRider: { amountMinor: Number(end.cash_collected_minor) } });
      expect(tax["collectFromRider"]["amountMinor"] + tax["moveraPart"]["amountMinor"] + Number(end.wallet_applied_minor ?? 0)).toBe(tax["fixedPrice"]["amountMinor"]);
      expect(Number(end.movera_credit_minor)).toBe(credit);
      // The promotion counts exactly the credit Movera wrote (budget = what was paid).
      expect(await credits(tripId)).toEqual([credit]);
      expect(await holds(tripId)).toEqual([{ state: "counted", amount_minor: String(credit), release_reason: null }]);
      expect((await row(p["promotionId"])).paid_minor).toBe(String(credit));
    } finally {
      await taximeterLine(false);
    }
  });
});
