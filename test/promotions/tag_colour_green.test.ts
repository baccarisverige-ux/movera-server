import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPromotion, type PromotionInput } from "../../src/promotions/admin.js";
import { updatePromotion } from "../../src/promotions/edit.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { NOW, promoInput } from "./fixtures/world.js";

/** Owner 2026-12-22: a new promotion without a colour has a GREEN price tag; a promotion that exists keeps its colour. */
const GREEN = "#347F54";
const BLUE = "#2563EB";
const MARKETING = { subjectId: "adm_marketing", role: "content", perms: ["riders.promotions"] };
const LOOK = { subjectId: "adm_look", role: "ops", perms: ["riders.promotions", "riders.promotions.look"] };
const picked = { audience: "picked", pickedRiderIds: ["rdr_1"] } satisfies Partial<PromotionInput>;

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.drop();
});
const create = (who: typeof MARKETING, o: object = {}) => database.db.transaction().execute((trx) => createPromotion(trx, who, promoInput({ ...picked, ...o }), NOW));
const edit = (who: typeof MARKETING, p: { promotion_id: string; version: number }, o: object = {}) => database.db.transaction().execute((trx) => updatePromotion(trx, who, p.promotion_id, promoInput({ ...picked, ...o }), p.version, NOW));

describe("the default price tag colour", () => {
  it("a new promotion without a colour is green", async () => {
    expect((await create(MARKETING)).tag_colour).toBe(GREEN);
  });
  it("an existing promotion keeps its own colours when an edit sends none", async () => {
    const p = await create(LOOK, { tagColour: BLUE, bandColour: "#112233" });
    const after = await edit(MARKETING, p, { percentOff: 15 });
    expect([after.tag_colour, after.band_colour, Number(after.percent_off)]).toEqual([BLUE, "#112233", 15]);
  });
  it("an admin without the colour right edits a promotion that has its own colour, when he sends it unchanged", async () => {
    const p = await create(LOOK, { tagColour: "#AA0000" });
    expect((await edit(MARKETING, p, { tagColour: "#aa0000" })).tag_colour.toUpperCase()).toBe("#AA0000");
    await expect(edit(MARKETING, { ...p, version: p.version + 1 }, { tagColour: "#BB0000" })).rejects.toMatchObject({ options: { reason: "promotion_role" } });
  });
  it("an older admin page that still sends blue can create without the colour right; another colour cannot", async () => {
    expect((await create(MARKETING, { tagColour: BLUE })).tag_colour).toBe(BLUE);
    await expect(create(MARKETING, { tagColour: "#FF0000" })).rejects.toMatchObject({ options: { reason: "promotion_role" } });
  });
});
