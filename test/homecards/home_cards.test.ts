import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR, contract } from "../../src/contract/contract.js";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { adminSession } from "../support/admin.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * v0.18.211 (contract.json#homeCards; Rules plan/HOMECARDS-JOB1-STEPS-S3.md S-2 + Fable fixes J). Rule 36: fails on
 * main — there is no /admin/home-cards, no home_cards / home_card_images (migration 0164) and no homeCards in the rider
 * config. Every setting is per country (?country=, the admin's top country selector). Ships OFF.
 */
const HC = (contract as unknown as { homeCards: { image: { out: { width: number; height: number; targetBytes: number; maxBytes: number } } } }).homeCards;
const OUT = HC.image.out;
const L = (sv: string, en: string, fr: string) => ({ sv, en, fr });
const CARD = {
  on: true,
  title: L("Res tryggt", "Ride safely", "Roulez serein"),
  body: L("Dela din resa med en vän.", "Share your trip with a friend.", "Partagez votre trajet."),
  button: L("Läs mer", "Read more", "En savoir plus"),
  action: "open_safety",
  colour: "#1A7F37",
};
const ALT = L("En bil i staden", "A car in the city", "Une voiture en ville");

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-09T10:00:00Z") };
let admin: { adminId: string; headers: Record<string, string> };
let rider: Record<string, string>;
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));
const RIDER_DOC = (() => {
  const doc = sample("rider_app_config");
  delete doc.homeCards; // the server adds it; the published document never holds it
  return doc;
})();

async function publishRiderDoc(extra: Record<string, unknown> = {}) {
  await database.db.deleteFrom("config_live").where("doc", "=", "rider_app_config").where("zone_id", "=", "Z001").execute();
  await database.db.insertInto("config_live").values({ doc: "rider_app_config", zone_id: "Z001", version: 1, document: JSON.stringify({ ...RIDER_DOC, ...extra }), published_at: clock.now, published_by: null }).execute();
  forgetLiveDocuments();
}

function multipart(file: Buffer, mediaType: string, fileName = "pic.jpg") {
  const boundary = "----movera-test-boundary";
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: ${mediaType}\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { payload: Buffer.concat([head, file, tail]), contentType: `multipart/form-data; boundary=${boundary}` };
}
let uploads = 0;
function upload(cardId: string, file: Buffer, mediaType: string, headers = admin.headers) {
  const body = multipart(file, mediaType);
  return app.inject({ method: "POST", url: `/api/v1/admin/home-cards/${cardId}/image`, headers: { ...headers, "content-type": body.contentType, "idempotency-key": `hc-upload-${++uploads}-${Date.now()}` }, payload: body.payload });
}
const list = (country = "SE", headers = admin.headers) => call(app, "GET", `/admin/home-cards?country=${country}`, headers);
const create = (card: Record<string, unknown> = CARD, country = "SE", headers = admin.headers) => call(app, "POST", `/admin/home-cards?country=${country}`, headers, card);
const serve = (on: boolean, country = "SE", headers = admin.headers) => call(app, "PUT", `/admin/home-cards/settings?country=${country}`, headers, { serve: on });
const riderConfig = async () => (await call(app, "GET", "/rider/config?zoneId=Z001", rider)).json();

// A 2400 x 1600 photo with EXIF + GPS, as a phone camera sends it.
async function cameraJpeg(): Promise<Buffer> {
  return sharp({ create: { width: 2400, height: 1600, channels: 3, background: { r: 40, g: 120, b: 200 } } })
    .composite([{ input: Buffer.from(`<svg width="2400" height="1600"><circle cx="1200" cy="800" r="600" fill="#e0a030"/></svg>`), top: 0, left: 0 }])
    .withExif({ IFD0: { Make: "PhoneCo", Model: "Camera 9", Artist: "Private Person" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "59/1 19/1 0/1", GPSLongitudeRef: "E", GPSLongitude: "18/1 4/1 0/1" } })
    .jpeg({ quality: 95 })
    .toBuffer();
}

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  await publishRiderDoc();
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(async () => {
  clock.now = new Date(clock.now.getTime() + 60_000);
  admin = await adminSession(app, database.db, "config", { now: clock.now });
  rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
});

describe("sharp", () => {
  it("sharp_builds: the image library loads its prebuilt linux binary and encodes webp", async () => {
    const out = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#fff" } }).webp().toBuffer();
    expect(out.subarray(8, 12).toString("ascii")).toBe("WEBP");
    expect(sharp.versions.vips).toMatch(/^\d+\.\d+/);
  });
});

describe("migration 0164", () => {
  it("0164_additive: only new tables, no change to an existing one", () => {
    const sql = readFileSync(new URL("../../migrations/0164_home_cards.sql", import.meta.url), "utf8");
    const statements = sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    expect(statements).not.toMatch(/\b(DROP\s|ALTER\s|UPDATE\s+\w|DELETE\s+FROM|TRUNCATE|RENAME)/i);
    expect(statements).toMatch(/CREATE TABLE IF NOT EXISTS home_cards\b/);
    expect(statements).toMatch(/CREATE TABLE IF NOT EXISTS home_card_images\b/);
    expect(statements).toMatch(/CREATE TABLE IF NOT EXISTS home_card_settings\b/);
  });

  it("seed_plan_ahead_present: every country starts with its plan_ahead card on, order 0, serve off", async () => {
    for (const country of ["SE", "FR", "TN"]) {
      const res = await list(country);
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json();
      expect(body).toMatchObject({ country, serve: false, storySeconds: 4, switchMs: 900 });
      expect(body.cards).toHaveLength(1);
      expect(body.cards[0]).toMatchObject({ kind: "plan_ahead", on: true, order: 0, action: "open_schedule", country, imageVersion: 0 });
      expect(body.cards[0].id).toMatch(/^hc_[0-9a-z]{8,32}$/);
      expect(body.cards[0].title).toBeUndefined(); // today's card: the app's own texts
    }
  });
});

describe("admin cards", () => {
  it("creates a default card last in the order, with ink from the colour", async () => {
    const res = await create({ ...CARD, colour: "#FFD400" });
    expect(res.statusCode, res.body).toBe(201);
    const card = res.json();
    expect(card).toMatchObject({ kind: "default", on: true, country: "SE", ink: "#000000", imageVersion: 0, updatedBy: admin.adminId });
    const all = (await list()).json().cards as Array<{ id: string; order: number }>;
    expect(all.at(-1)!.id).toBe(card.id);
    expect(all.map((c) => c.order)).toEqual([...all.keys()]);
    await call(app, "DELETE", `/admin/home-cards/${card.id}`, admin.headers);
  });

  it("three_langs_required + text limits: a missing language or a too-long text is 400 texts_required", async () => {
    for (const bad of [
      { ...CARD, title: { sv: "A", en: "B" } },
      { ...CARD, body: undefined },
      { ...CARD, title: L("x".repeat(41), "A", "B") },
      { ...CARD, button: L("A", "B", "   ") },
    ]) {
      const res = await create(bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json().reason).toBe("texts_required");
    }
  });

  it("unknown_action_400: only the fixed action list, never a URL", async () => {
    const res = await create({ ...CARD, action: "open_url" });
    expect(res.statusCode).toBe(400);
    expect(res.json().reason).toBe("unknown_action");
    const withUrl = await create({ ...CARD, url: "https://example.com" });
    expect(withUrl.statusCode).toBe(400);
  });

  it("bad colour is 400 bad_colour", async () => {
    const res = await create({ ...CARD, colour: "#abc" });
    expect(res.statusCode).toBe(400);
    expect(res.json().reason).toBe("bad_colour");
  });

  it("plan_ahead_not_deletable: 409 plan_ahead_cannot_delete", async () => {
    const plan = (await list()).json().cards.find((c: { kind: string }) => c.kind === "plan_ahead");
    const res = await call(app, "DELETE", `/admin/home-cards/${plan.id}`, admin.headers);
    expect(res.statusCode).toBe(409);
    expect(res.json().reason).toBe("plan_ahead_cannot_delete");
  });

  it("turn_off_last_on_card_409_last_card_on: via PUT, order and delete, and nothing changes", async () => {
    const plan = (await list()).json().cards.find((c: { kind: string }) => c.kind === "plan_ahead");
    const put = await call(app, "PUT", `/admin/home-cards/${plan.id}`, admin.headers, { on: false, action: "open_schedule", colour: "#30506E" });
    expect(put.statusCode).toBe(409);
    expect(put.json().reason).toBe("last_card_on");

    const order = await call(app, "PUT", "/admin/home-cards/order?country=SE", admin.headers, { cards: [{ id: plan.id, on: false }] });
    expect(order.statusCode).toBe(409);
    expect(order.json().reason).toBe("last_card_on");

    // Two cards: plan_ahead off, the new one on; deleting the new one would leave none on.
    const extra = (await create()).json();
    const ok = await call(app, "PUT", "/admin/home-cards/order?country=SE", admin.headers, { cards: [{ id: extra.id, on: true }, { id: plan.id, on: false }] });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().cards.map((c: { id: string; on: boolean; order: number }) => [c.id, c.on, c.order])).toEqual([[extra.id, true, 0], [plan.id, false, 1]]);
    const del = await call(app, "DELETE", `/admin/home-cards/${extra.id}`, admin.headers);
    expect(del.statusCode).toBe(409);
    expect(del.json().reason).toBe("last_card_on");
    // Restore: plan_ahead on and first again, then the extra card can go.
    await call(app, "PUT", "/admin/home-cards/order?country=SE", admin.headers, { cards: [{ id: plan.id, on: true }, { id: extra.id, on: true }] });
    expect((await call(app, "DELETE", `/admin/home-cards/${extra.id}`, admin.headers)).statusCode).toBe(204);
    expect((await list()).json().cards).toHaveLength(1);
  });

  it("order must list every card of the country exactly once", async () => {
    const plan = (await list()).json().cards[0];
    const extra = (await create()).json();
    const res = await call(app, "PUT", "/admin/home-cards/order?country=SE", admin.headers, { cards: [{ id: plan.id, on: true }] });
    expect(res.statusCode).toBe(400);
    const dup = await call(app, "PUT", "/admin/home-cards/order?country=SE", admin.headers, { cards: [{ id: plan.id, on: true }, { id: plan.id, on: true }] });
    expect(dup.statusCode).toBe(400);
    await call(app, "DELETE", `/admin/home-cards/${extra.id}`, admin.headers);
  });

  it("per country: a card of FR is not in SE's list, and an admin of SE zones only cannot touch FR", async () => {
    const fr = (await create(CARD, "FR")).json();
    expect(fr.country).toBe("FR");
    expect((await list("SE")).json().cards.some((c: { id: string }) => c.id === fr.id)).toBe(false);
    const seOnly = await adminSession(app, database.db, "config", { zoneIds: ["Z001"], now: clock.now });
    expect((await list("FR", seOnly.headers)).statusCode).toBe(403);
    expect((await call(app, "PUT", `/admin/home-cards/${fr.id}`, seOnly.headers, CARD)).statusCode).toBe(403);
    expect((await serve(true, "FR", seOnly.headers)).statusCode).toBe(403);
    expect((await list("SE", seOnly.headers)).statusCode).toBe(200);
    await call(app, "DELETE", `/admin/home-cards/${fr.id}`, admin.headers);
  });

  it("read needs settings.read, a change settings.publish", async () => {
    const content = await adminSession(app, database.db, "content", { now: clock.now });
    expect((await list("SE", content.headers)).statusCode).toBe(200);
    const res = await create(CARD, "SE", content.headers);
    expect(res.statusCode).toBe(403);
    expect((await serve(true, "SE", content.headers)).statusCode).toBe(403);
  });

  it("audit_has_author: every change is one audit row with the admin", async () => {
    const card = (await create()).json();
    await call(app, "PUT", `/admin/home-cards/${card.id}`, admin.headers, { ...CARD, colour: "#30506E" });
    await serve(false);
    await call(app, "DELETE", `/admin/home-cards/${card.id}`, admin.headers);
    const rows = await database.db.selectFrom("admin_audit").select(["action", "admin_id", "target_id"]).where("admin_id", "=", admin.adminId).orderBy("at").execute();
    expect(rows.map((r) => r.action)).toEqual(["home_card.create", "home_card.edit", "home_card.settings", "home_card.delete"]);
    expect(rows.every((r) => r.admin_id === admin.adminId)).toBe(true);
  });
});

describe("rider config", () => {
  it("rider_config_no_homeCards_when_switch_off (default)", async () => {
    await serve(false);
    expect((await riderConfig()).homeCards).toBeUndefined();
  });

  it("rider_config_only_on_sorted: only ON cards, by order, plan_ahead without texts; FR switch does not serve SE", async () => {
    const a = (await create({ ...CARD, title: L("A", "A", "A") })).json();
    const b = (await create({ ...CARD, title: L("B", "B", "B"), on: false })).json();
    const c = (await create({ ...CARD, title: L("C", "C", "C"), colour: "#FFFFFF" })).json();
    const plan = (await list()).json().cards[0];
    await call(app, "PUT", "/admin/home-cards/order?country=SE", admin.headers, { cards: [c, plan, a, b].map((x) => ({ id: x.id, on: x.id !== b.id })) });
    await serve(true, "FR");
    expect((await riderConfig()).homeCards).toBeUndefined();
    await serve(true);
    const hc = (await riderConfig()).homeCards;
    expect(hc).toMatchObject({ storySeconds: 4, switchMs: 900 });
    expect(hc.cards.map((x: { id: string }) => x.id)).toEqual([c.id, plan.id, a.id]);
    expect(hc.cards[0]).toMatchObject({ kind: "default", ink: "#000000", title: L("C", "C", "C"), action: "open_safety" });
    expect(hc.cards[0].on).toBeUndefined();
    expect(hc.cards[1]).toEqual({ id: plan.id, kind: "plan_ahead", order: 1, action: "open_schedule", colour: plan.colour, ink: plan.ink });
    for (const x of [a, b, c]) await call(app, "DELETE", `/admin/home-cards/${x.id}`, admin.headers);
    await serve(false);
  });

  it("book_later_off_plan_ahead_not_in_story + only card equals today (no homeCards)", async () => {
    const a = (await create()).json();
    await serve(true);
    await database.db.deleteFrom("config_live").where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").execute();
    const driverDoc = sample("driver_app_config");
    driverDoc.reservations = { ...(driverDoc.reservations ?? {}), on: false };
    await database.db.insertInto("config_live").values({ doc: "driver_app_config", zone_id: "Z001", version: 1, document: JSON.stringify(driverDoc), published_at: clock.now, published_by: null }).execute();
    forgetLiveDocuments();
    const cfg = await riderConfig();
    expect(cfg.booking.reservationsOn).toBe(false);
    expect(cfg.homeCards.cards.map((x: { id: string }) => x.id)).toEqual([a.id]);
    await call(app, "DELETE", `/admin/home-cards/${a.id}`, admin.headers);
    expect((await riderConfig()).homeCards).toBeUndefined();
    await database.db.deleteFrom("config_live").where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").execute();
    forgetLiveDocuments();
    await serve(false);
  });
});

describe("pictures", () => {
  it("a picture needs alt text in three languages first (400 alt_required)", async () => {
    const card = (await create()).json();
    const res = await upload(card.id, await cameraJpeg(), "image/jpeg");
    expect(res.statusCode).toBe(400);
    expect(res.json().reason).toBe("alt_required");
    await call(app, "DELETE", `/admin/home-cards/${card.id}`, admin.headers);
  });

  it("image_resized_to_fixed_box_and_small + exif_gps_stripped + reencoded_not_original_bytes", async () => {
    const card = (await create({ ...CARD, alt: ALT })).json();
    const original = await cameraJpeg();
    expect((await sharp(original).metadata()).exif).toBeDefined();
    const res = await upload(card.id, original, "image/jpeg");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ imageVersion: 1 });
    expect(res.json().imageBytes).toBeLessThanOrEqual(OUT.maxBytes);
    const pic = await call(app, "GET", `/admin/home-cards/${card.id}/image`, admin.headers);
    expect(pic.statusCode).toBe(200);
    expect(pic.headers["content-type"]).toBe("image/webp");
    const meta = await sharp(pic.rawPayload).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(["webp", OUT.width, OUT.height]);
    expect(meta.exif).toBeUndefined();
    expect(meta.icc).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(pic.rawPayload.length).toBeLessThanOrEqual(OUT.maxBytes);
    expect(pic.rawPayload.includes(Buffer.from("PhoneCo"))).toBe(false);
    expect(createHash("sha256").update(pic.rawPayload).digest("hex")).not.toBe(createHash("sha256").update(original).digest("hex"));
    // Stored sealed (never the plain bytes in the table).
    const row = await database.db.selectFrom("home_card_images").selectAll().where("card_id", "=", card.id).executeTakeFirstOrThrow();
    expect(row.ciphertext.includes(pic.rawPayload.subarray(0, 64))).toBe(false);
    expect(row).toMatchObject({ version: 1, width: OUT.width, height: OUT.height, byte_size: pic.rawPayload.length });
    await call(app, "DELETE", `/admin/home-cards/${card.id}`, admin.headers);
  });

  it("image_route_versioned_cacheable: rider URL carries the version, old version 404, private immutable cache", async () => {
    const card = (await create({ ...CARD, alt: ALT })).json();
    await upload(card.id, await cameraJpeg(), "image/jpeg");
    const png = await sharp({ create: { width: 900, height: 1200, channels: 4, background: "#336699" } }).png().toBuffer();
    const second = await upload(card.id, png, "image/png");
    expect(second.json().imageVersion).toBe(2);
    await serve(true);
    const hc = (await riderConfig()).homeCards;
    const mine = hc.cards.find((x: { id: string }) => x.id === card.id);
    expect(mine).toMatchObject({ imageVersion: 2, imageUrl: `/api/v1/rider/home-cards/${card.id}/image?v=2`, alt: ALT });
    const pic = await app.inject({ method: "GET", url: mine.imageUrl, headers: rider });
    expect(pic.statusCode).toBe(200);
    expect(pic.headers["content-type"]).toBe("image/webp");
    expect(pic.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    const old = await app.inject({ method: "GET", url: `/api/v1/rider/home-cards/${card.id}/image?v=1`, headers: rider });
    expect(old.statusCode).toBe(404);
    expect(old.json().reason).toBe("home_card_not_found");
    expect((await app.inject({ method: "GET", url: mine.imageUrl })).statusCode).toBe(401);
    await call(app, "DELETE", `/admin/home-cards/${card.id}`, admin.headers);
    await serve(false);
  });

  it("image_bad_type_400: checked on the bytes, not on the name or header", async () => {
    const card = (await create({ ...CARD, alt: ALT })).json();
    const fake = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(2000, 1)]);
    const res = await upload(card.id, fake, "image/jpeg");
    expect(res.statusCode).toBe(400);
    expect(res.json().reason).toBe("image_bad_type");
    const gif = await sharp({ create: { width: 10, height: 10, channels: 3, background: "#000" } }).gif().toBuffer();
    expect((await upload(card.id, gif, "image/gif")).json().reason).toBe("image_bad_type");
    await call(app, "DELETE", `/admin/home-cards/${card.id}`, admin.headers);
  });

  it("image_too_big: over 8 MB is 400 image_too_big (contract: no 413 code)", async () => {
    const card = (await create({ ...CARD, alt: ALT })).json();
    const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(8 * 1024 * 1024 + 10, 7)]);
    const res = await upload(card.id, big, "image/jpeg");
    expect(res.statusCode).toBe(400);
    expect(res.json().reason).toBe("image_too_big");
    await call(app, "DELETE", `/admin/home-cards/${card.id}`, admin.headers);
  });

  it("pixel_bomb_rejected: over 24 megapixels is refused before decoding", async () => {
    const card = (await create({ ...CARD, alt: ALT })).json();
    const bomb = await sharp({ create: { width: 6000, height: 5000, channels: 3, background: "#ffffff" } }).png({ compressionLevel: 9 }).toBuffer();
    expect(bomb.length).toBeLessThan(8 * 1024 * 1024);
    const res = await upload(card.id, bomb, "image/png");
    expect(res.statusCode).toBe(400);
    expect(res.json().reason).toBe("image_too_many_pixels");
    expect((await list()).json().cards.find((c: { id: string }) => c.id === card.id).imageVersion).toBe(0);
    await call(app, "DELETE", `/admin/home-cards/${card.id}`, admin.headers);
  });

  it("the plan_ahead card takes no picture", async () => {
    const plan = (await list()).json().cards[0];
    const res = await upload(plan.id, await cameraJpeg(), "image/jpeg");
    expect(res.statusCode).toBe(400);
  });
});
