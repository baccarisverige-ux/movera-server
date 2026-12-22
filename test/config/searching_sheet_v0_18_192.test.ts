import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { SEARCHING_SHEET_DEFAULTS, searchingSheetProblem, searchingSheetSetting, validImage, withNewGameWords } from "../../src/config/searchingSheet.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * v0.18.192 (contract.json#searchingSheet; owner 2026-11-30 "Ok so now build"): RiderAppConfig.searchingSheet — the
 * searching sheet cards per zone. GET /rider/config always serves it complete; a bad value is refused on save.
 */
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));

describe("searchingSheet unit", () => {
  it("defaults are the owner's: 10 s one round, game on, four cards in the owner's order", () => {
    const d = searchingSheetSetting(undefined);
    expect(d.autoAdvanceSeconds).toBe(10);
    expect(d.gameOn).toBe(true);
    expect(d.popupImage).toBeNull();
    expect(d.cards.map((c) => c.id)).toEqual(["safety", "payment", "places", "game"]);
    expect(d.cards[0]!.title.sv).toBe("Din trygghet");
    expect(d).toEqual(SEARCHING_SHEET_DEFAULTS);
  });
  it("keeps the stored order, fills missing cards, languages and bad values with defaults", () => {
    const s = searchingSheetSetting({ searchingSheet: { autoAdvanceSeconds: 2, gameOn: false, cards: [{ id: "game", on: false, title: { sv: "Parkera" } }, { id: "places", image: "https://x.test/a.jpg" }, { id: "nope" }] } });
    expect(s.autoAdvanceSeconds).toBe(10);
    expect(s.gameOn).toBe(false);
    expect(s.cards.map((c) => c.id)).toEqual(["game", "places", "safety", "payment"]);
    expect(s.cards[0]!.on).toBe(false);
    expect(s.cards[0]!.title).toEqual({ sv: "Parkera", fr: "Movera Race", en: "Movera Race" });
    expect(s.cards[1]!.image).toBe("https://x.test/a.jpg");
  });
  it("v0.18.231 (job 17): the old standard words of the game card are served as the new ones; a zone's own words stay; the stored document is not changed", () => {
    const now = SEARCHING_SHEET_DEFAULTS.cards.find((c) => c.id === "game")!;
    expect(now.title.sv).toBe("Movera Race");
    const stored = { searchingSheet: { gameOn: false, cards: [{ id: "game", on: false, title: { sv: "Movera Park", fr: " Movera Park ", en: "Our game" }, text: { sv: "Parkera bilen i den gröna rutan.", fr: "Garez la voiture dans la case verte.", en: "Park the car in the green spot." }, button: { sv: "Kör" } }, { id: "places", title: { sv: "Movera Park" } }] } };
    const before = structuredClone(stored);
    const [game, places] = searchingSheetSetting(stored).cards;
    expect(game).toMatchObject({ on: false, title: { sv: "Movera Race", fr: "Movera Race", en: "Our game" }, text: now.text, button: { sv: "Kör" } });
    expect(places!.title.sv).toBe("Movera Park");
    expect(withNewGameWords(stored)).toEqual({ searchingSheet: { gameOn: false, cards: [{ ...stored.searchingSheet.cards[0], title: { sv: "Movera Race", fr: "Movera Race", en: "Our game" }, text: now.text }, stored.searchingSheet.cards[1]] } });
    expect(stored).toEqual(before);
    for (const odd of [{}, { searchingSheet: null }, { searchingSheet: { cards: "x" } }, { searchingSheet: { cards: [null, { id: "game" }, { id: "game", title: 5 }] } }]) expect(withNewGameWords(odd)).toEqual(odd);
  });
  it("problems: bad seconds, unknown id, twice the same id, http image, long text", () => {
    expect(searchingSheetProblem({})).toBeNull();
    expect(searchingSheetProblem({ searchingSheet: { autoAdvanceSeconds: 0, cards: [{ id: "safety", image: "data:image/jpeg;base64,AAAA" }] } })).toBeNull();
    expect(searchingSheetProblem({ searchingSheet: { autoAdvanceSeconds: 2 } })).toMatch(/autoAdvanceSeconds/);
    expect(searchingSheetProblem({ searchingSheet: { cards: [{ id: "x" }] } })).toMatch(/id/);
    expect(searchingSheetProblem({ searchingSheet: { cards: [{ id: "game" }, { id: "game" }] } })).toMatch(/once/);
    expect(searchingSheetProblem({ searchingSheet: { popupImage: "http://x.test/a.jpg" } })).toMatch(/popupImage/);
    expect(searchingSheetProblem({ searchingSheet: { cards: [{ id: "game", title: { sv: "x".repeat(81) } }] } })).toMatch(/title/);
  });
  it("an uploaded picture is at most 150,000 characters, so five fit in the 1 MB save body", () => {
    const pic = (len: number) => "data:image/jpeg;base64," + "A".repeat(len - 23);
    expect(validImage(pic(150_000))).toBe(true);
    expect(validImage(pic(150_001))).toBe(false);
    expect(searchingSheetProblem({ searchingSheet: { popupImage: pic(150_001) } })).toMatch(/150,000/);
    const five = { searchingSheet: { popupImage: pic(150_000), cards: ["safety", "payment", "places", "game"].map((id) => ({ id, image: pic(150_000) })) } };
    expect(searchingSheetProblem(five)).toBeNull();
    expect(JSON.stringify(five).length).toBeLessThan(1_048_576);
  });
});

describe("searchingSheet routes", () => {
  let database: TestDatabase;
  let app: FastifyInstance;
  const clock = { now: new Date("2026-11-30T12:00:00Z") };
  beforeAll(async () => {
    database = await freshDatabase();
    app = await testWorld(database.db, database.url, clock);
    await database.db.insertInto("config_live").values([
      { doc: "rider_app_config", zone_id: "Z001", version: 1, document: JSON.stringify({ ...sample("rider_app_config"), searchingSheet: { cards: [{ id: "game", on: false }] } }), published_at: clock.now, published_by: null },
    ]).execute();
  });
  afterAll(async () => {
    await app.close();
    await database.drop();
  });
  it("GET /rider/config serves searchingSheet complete; PUT refuses a bad one (400 invalid_document)", async () => {
    const rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
    const config = (await call(app, "GET", "/rider/config?zoneId=Z001", rider)).json();
    const sheet = (config.document ?? config).searchingSheet;
    expect(sheet.autoAdvanceSeconds).toBe(10);
    expect(sheet.cards.map((c: { id: string }) => c.id)).toEqual(["game", "safety", "payment", "places"]);
    expect(sheet.cards[0].on).toBe(false);
    const admin = await adminSession(app, database.db, "super", { now: clock.now });
    const draft = (await call(app, "GET", "/admin/config/rider_app_config?zoneId=Z001", admin.headers)).json();
    const bad = await call(app, "PUT", "/admin/config/rider_app_config", admin.headers, { expectedVersion: draft.version, zoneId: "Z001", document: { ...draft.document, searchingSheet: { autoAdvanceSeconds: 99 } } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().reason).toBe("invalid_document");
    const good = await call(app, "PUT", "/admin/config/rider_app_config", admin.headers, { expectedVersion: draft.version, zoneId: "Z001", document: { ...draft.document, searchingSheet: { autoAdvanceSeconds: 0, gameOn: false, popupImage: "https://cdn.test/clock.jpg", cards: [] } } });
    expect(good.statusCode).toBe(200);
  });
  it("v0.18.231: a zone that saved the old game words: the rider app and the admin's read show the new ones, nothing stored changes", async () => {
    const saved = { ...sample("rider_app_config"), searchingSheet: { cards: [{ id: "game", title: { sv: "Movera Park" }, text: { sv: "Parkera bilen i den gröna rutan." } }] } };
    await database.db.updateTable("config_live").set({ document: JSON.stringify(saved) }).where("doc", "=", "rider_app_config").where("zone_id", "=", "Z001").execute();
    await database.db.deleteFrom("config_drafts").where("doc", "=", "rider_app_config").where("zone_id", "=", "Z001").execute();
    const rider = (await signIn(app, TEST_PHONES[1]!, "rider")).headers;
    const config = (await call(app, "GET", "/rider/config?zoneId=Z001", rider)).json();
    const admin = await adminSession(app, database.db, "super", { now: clock.now });
    const read = (await call(app, "GET", "/admin/config/rider_app_config?zoneId=Z001", admin.headers)).json();
    for (const sheet of [(config.document ?? config).searchingSheet, read.document.searchingSheet]) expect(sheet.cards[0]).toMatchObject({ id: "game", title: { sv: "Movera Race" }, text: { sv: "Väj för bilarna och ta M-mynten." } });
    const row = await database.db.selectFrom("config_live").select("document").where("doc", "=", "rider_app_config").where("zone_id", "=", "Z001").executeTakeFirstOrThrow();
    expect((row.document as typeof saved).searchingSheet).toEqual(saved.searchingSheet);
  });
});
