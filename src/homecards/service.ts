import { randomBytes } from "node:crypto";
import type { Executor } from "../db/db.js";
import type { HomeCardsTable, Localized } from "../db/schema/homeCards.js";
import type { Selectable } from "kysely";
import { contract } from "../contract/contract.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { API_PREFIX } from "../http/prefix.js";

/**
 * v0.18.211 (contract.json#homeCards): Home cards per country. Every country with a zone has one plan_ahead card
 * (today's card, never deleted); at least one card stays on (409 last_card_on); the switch home.cards.serve is per
 * country and off by default. Each change locks the country's cards so two admins cannot both turn off "the other" card.
 */
type Rules = {
  kinds: string[];
  languages: Array<keyof Localized>;
  limits: { title: number; body: number; button: number; alt: number };
  actions: string[];
  colour: { pattern: string };
  ink: { black: string; white: string };
  story: { storySeconds: number; switchMs: number };
};
export const HC = (contract as unknown as { homeCards: Rules }).homeCards;
const COLOUR = new RegExp(HC.colour.pattern);
const PLAN_AHEAD_COLOUR = "#30506E";

type Row = Selectable<HomeCardsTable>;
export type CardInput = { on: boolean; title?: Localized; body?: Localized; button?: Localized; alt?: Localized; action: string; colour: string };

/** WCAG 2 relative luminance and contrast (contract.json#homeCards.ink). */
function luminance(hex: string): number {
  const ch = (i: number) => {
    const x = parseInt(hex.slice(i, i + 2), 16) / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5);
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};
export const inkFor = (colour: string) => (contrast(colour, HC.ink.black) >= contrast(colour, HC.ink.white) ? HC.ink.black : HC.ink.white);

// ---------------------------------------------------------------- validation (contract.json#homeCards rules)
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
function localized(v: unknown, limit: number): Localized | null {
  if (!isObj(v)) return null;
  const keys = Object.keys(v);
  if (keys.length !== HC.languages.length || !HC.languages.every((l) => keys.includes(l))) return null;
  for (const l of HC.languages) {
    const t = v[l];
    if (typeof t !== "string" || t.trim().length < 1 || t.length > limit) return null;
  }
  return { sv: (v["sv"] as string).trim(), en: (v["en"] as string).trim(), fr: (v["fr"] as string).trim() };
}
const FIELDS = ["on", "title", "body", "button", "alt", "action", "colour"];
const TEXTS = ["title", "body", "button", "alt"] as const;

/** A POST / PUT body. A plan_ahead card takes only on, action and colour. */
export function parseCardInput(body: unknown, kind: "plan_ahead" | "default"): CardInput {
  if (!isObj(body)) throw badRequest("Send a card.", "invalid_body");
  for (const key of Object.keys(body)) {
    if (/url|link|href/i.test(key)) throw badRequest("A card opens one of the fixed actions; no link.", "unknown_action");
    if (!FIELDS.includes(key)) throw badRequest(`${key} is not a field of a card.`, "invalid_body");
  }
  if (typeof body["action"] !== "string" || !HC.actions.includes(body["action"])) throw badRequest(`action must be one of ${HC.actions.join(", ")}.`, "unknown_action");
  if (typeof body["colour"] !== "string" || !COLOUR.test(body["colour"])) throw badRequest("colour must be #RRGGBB in capitals.", "bad_colour");
  const on = body["on"] === undefined ? true : body["on"];
  if (typeof on !== "boolean") throw badRequest("on must be true or false.", "invalid_body");
  const input: CardInput = { on, action: body["action"], colour: body["colour"] };
  if (kind === "plan_ahead") {
    if (TEXTS.some((k) => body[k] !== undefined)) throw badRequest("The Plan ahead card uses the app's own texts and picture.", "invalid_body");
    return input;
  }
  for (const k of ["title", "body", "button"] as const) {
    const v = localized(body[k], HC.limits[k]);
    if (v === null) throw badRequest(`${k} is needed in sv, en and fr, 1-${HC.limits[k]} characters each.`, "texts_required");
    input[k] = v;
  }
  if (body["alt"] !== undefined && body["alt"] !== null) {
    const alt = localized(body["alt"], HC.limits.alt);
    if (alt === null) throw badRequest(`alt is needed in sv, en and fr, 1-${HC.limits.alt} characters each.`, "alt_required");
    input.alt = alt;
  }
  return input;
}

// ---------------------------------------------------------------- views
const imagePath = (scope: "rider" | "admin", row: Row) => `${API_PREFIX}/${scope}/home-cards/${row.card_id}/image${scope === "rider" ? `?v=${row.image_version}` : ""}`;
const texts = (row: Row) => ({
  ...(row.title ? { title: row.title } : {}),
  ...(row.body ? { body: row.body } : {}),
  ...(row.button ? { button: row.button } : {}),
  ...(row.alt ? { alt: row.alt } : {}),
});

export function adminCard(row: Row, imageBytes?: number) {
  return {
    id: row.card_id, country: row.country, kind: row.kind, on: row.is_on, order: row.sort_order, ...texts(row),
    action: row.action, colour: row.colour, ink: inkFor(row.colour),
    ...(row.image_version > 0 ? { imageUrl: imagePath("admin", row), ...(imageBytes !== undefined ? { imageBytes } : {}) } : {}),
    imageVersion: row.image_version, updatedAt: row.updated_at.toISOString(), ...(row.updated_by ? { updatedBy: row.updated_by } : {}),
  };
}

export function riderCard(row: Row) {
  return {
    id: row.card_id, kind: row.kind, order: row.sort_order, ...texts(row), action: row.action, colour: row.colour, ink: inkFor(row.colour),
    ...(row.image_version > 0 ? { imageUrl: imagePath("rider", row), imageVersion: row.image_version } : {}),
  };
}

// ---------------------------------------------------------------- reads and writes
export function newCardId(): string {
  return `hc_${randomBytes(10).toString("hex")}`;
}

/** The country's plan_ahead card exists (a country whose first zone came after migration 0164 gets it here). */
export async function ensureCountry(ex: Executor, country: string): Promise<void> {
  const zone = await ex.selectFrom("zones").select("zone_id").where("country", "=", country).executeTakeFirst();
  if (zone === undefined) throw notFound("No zone in this country.", "country_not_found");
  await ex
    .insertInto("home_cards")
    .values({ card_id: `hc_planahead${country.toLowerCase()}`, country, kind: "plan_ahead", is_on: true, sort_order: 0, action: "open_schedule", colour: PLAN_AHEAD_COLOUR })
    .onConflict((oc) => oc.doNothing())
    .execute();
}

/** The country's cards in order; forUpdate locks them for the rest of the transaction. */
export async function countryCards(ex: Executor, country: string, forUpdate = false): Promise<Row[]> {
  let q = ex.selectFrom("home_cards").selectAll().where("country", "=", country).orderBy("sort_order").orderBy("created_at").orderBy("card_id");
  if (forUpdate) q = q.forUpdate();
  return q.execute();
}

export async function serveOn(ex: Executor, country: string): Promise<boolean> {
  const row = await ex.selectFrom("home_card_settings").select("serve").where("country", "=", country).executeTakeFirst();
  return row?.serve ?? false;
}

export async function adminView(ex: Executor, country: string) {
  const cards = await countryCards(ex, country);
  const sizes = cards.length === 0 ? [] : await ex.selectFrom("home_card_images").select(["card_id", "byte_size"]).where("card_id", "in", cards.map((c) => c.card_id)).execute();
  const size = new Map(sizes.map((s) => [s.card_id, s.byte_size]));
  return { country, serve: await serveOn(ex, country), storySeconds: HC.story.storySeconds, switchMs: HC.story.switchMs, cards: cards.map((c) => adminCard(c, size.get(c.card_id))) };
}

export async function cardById(ex: Executor, cardId: string, forUpdate = false): Promise<Row> {
  let q = ex.selectFrom("home_cards").selectAll().where("card_id", "=", cardId);
  if (forUpdate) q = q.forUpdate();
  const row = await q.executeTakeFirst();
  if (row === undefined) throw notFound("No such Home card.", "home_card_not_found");
  return row;
}

const lastCardOn = () => new ApiError("conflict", "At least one card must stay on in the country.", { reason: "last_card_on" });
const json = (v: Localized | undefined | null) => (v ? JSON.stringify(v) : null);

export async function createCard(ex: Executor, country: string, input: CardInput, by: string, now: Date): Promise<Row> {
  const cards = await countryCards(ex, country, true);
  const order = cards.reduce((m, c) => Math.max(m, c.sort_order + 1), 0);
  if (!input.on && !cards.some((c) => c.is_on)) throw lastCardOn();
  return ex
    .insertInto("home_cards")
    .values({ card_id: newCardId(), country, kind: "default", is_on: input.on, sort_order: order, title: json(input.title), body: json(input.body), button: json(input.button), alt: json(input.alt), action: input.action, colour: input.colour, created_at: now, updated_at: now, updated_by: by })
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function updateCard(ex: Executor, card: Row, input: CardInput, by: string, now: Date): Promise<Row> {
  const cards = await countryCards(ex, card.country, true);
  if (!input.on && !cards.some((c) => c.card_id !== card.card_id && c.is_on)) throw lastCardOn();
  if (card.kind === "default" && card.image_version > 0 && input.alt === undefined) throw badRequest("A card with a picture needs its alt text in sv, en and fr.", "alt_required");
  return ex
    .updateTable("home_cards")
    .set({ is_on: input.on, action: input.action, colour: input.colour, updated_at: now, updated_by: by, ...(card.kind === "default" ? { title: json(input.title), body: json(input.body), button: json(input.button), alt: json(input.alt) } : {}) })
    .where("card_id", "=", card.card_id)
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function deleteCard(ex: Executor, card: Row, now: Date, by: string): Promise<void> {
  if (card.kind === "plan_ahead") throw new ApiError("conflict", "The Plan ahead card cannot be deleted; turn it off instead.", { reason: "plan_ahead_cannot_delete" });
  const cards = await countryCards(ex, card.country, true);
  if (!cards.some((c) => c.card_id !== card.card_id && c.is_on)) throw lastCardOn();
  await ex.deleteFrom("home_cards").where("card_id", "=", card.card_id).execute();
  const rest = cards.filter((c) => c.card_id !== card.card_id);
  for (const [i, c] of rest.entries()) if (c.sort_order !== i) await ex.updateTable("home_cards").set({ sort_order: i, updated_at: now, updated_by: by }).where("card_id", "=", c.card_id).execute();
}

export async function setOrder(ex: Executor, country: string, wanted: Array<{ id: string; on: boolean }>, by: string, now: Date): Promise<void> {
  const cards = await countryCards(ex, country, true);
  const ids = new Set(cards.map((c) => c.card_id));
  const given = new Set(wanted.map((w) => w.id));
  if (given.size !== wanted.length || given.size !== ids.size || ![...given].every((id) => ids.has(id))) {
    throw badRequest("List every card of the country exactly once.", "invalid_body");
  }
  if (!wanted.some((w) => w.on)) throw lastCardOn();
  const before = new Map(cards.map((c) => [c.card_id, c]));
  for (const [i, w] of wanted.entries()) {
    const c = before.get(w.id)!;
    if (c.sort_order !== i || c.is_on !== w.on) await ex.updateTable("home_cards").set({ sort_order: i, is_on: w.on, updated_at: now, updated_by: by }).where("card_id", "=", w.id).execute();
  }
}

export async function setServe(ex: Executor, country: string, serve: boolean, by: string, now: Date): Promise<void> {
  await ex
    .insertInto("home_card_settings")
    .values({ country, serve, updated_at: now, updated_by: by })
    .onConflict((oc) => oc.column("country").doUpdateSet({ serve, updated_at: now, updated_by: by }))
    .execute();
}
