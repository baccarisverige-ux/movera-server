import { contract } from "../contract/contract.js";

/**
 * Contract v0.18.192 (contract.json#searchingSheet; owner 2026-11-30 "Ok so now build"): the rider searching sheet v2
 * settings per zone, in the zone's rider document (RiderAppConfig.searchingSheet). GET /rider/config always serves it
 * complete (stored values, every missing or bad value = the default, the four cards present: stored order first);
 * PUT / publish refuses a bad value (400 invalid_document).
 */
export const CARD_IDS = ["safety", "payment", "places", "game"] as const;
export type CardId = (typeof CARD_IDS)[number];
type Lang = { sv: string; fr: string; en: string };
export type SearchingCard = { id: CardId; on: boolean; image: string | null; title: Lang; text: Lang; button: Lang };
export type SearchingSheet = { autoAdvanceSeconds: number; gameOn: boolean; popupImage: string | null; cards: SearchingCard[] };
type Doc = Record<string, unknown>;

export const SEARCHING_SHEET_DEFAULTS = (contract as unknown as { configDefaults: { searchingSheet: SearchingSheet } }).configDefaults.searchingSheet;
/**
 * v0.18.231 (contract.json#searchingSheet.gameBefore; job 17): the game card's standard words before Movera Race. A zone
 * that saved them never chose them, so it is served the new standard; a zone's own words stay. Nothing stored changes.
 */
const OLD_GAME_WORDS: { title: Lang; text: Lang } = {
  title: { sv: "Movera Park", fr: "Movera Park", en: "Movera Park" },
  text: { sv: "Parkera bilen i den gröna rutan.", fr: "Garez la voiture dans la case verte.", en: "Park the car in the green spot." },
};
const LIMITS = { title: 80, text: 160, button: 30 } as const;
const LANGS = ["sv", "fr", "en"] as const;

const isObject = (value: unknown): value is Doc => typeof value === "object" && value !== null && !Array.isArray(value);
const validSeconds = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && (v === 0 || (v >= 3 && v <= 60));
/** An https URL (≤ 2,048) or an uploaded data URL (jpeg/png/webp, ≤ 150,000 characters). */
export function validImage(v: unknown): v is string {
  if (typeof v !== "string") return false;
  if (v.startsWith("https://")) return v.length <= 2048 && !/\s/.test(v);
  return /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(v) && v.length <= 150_000;
}
const validText = (v: unknown, max: number): v is string => typeof v === "string" && v.trim().length >= 1 && v.length <= max;

function langOf(raw: unknown, fallback: Lang, max: number): Lang {
  const own = isObject(raw) ? raw : {};
  return { sv: validText(own["sv"], max) ? own["sv"] : fallback.sv, fr: validText(own["fr"], max) ? own["fr"] : fallback.fr, en: validText(own["en"], max) ? own["en"] : fallback.en };
}

/** A rider document whose game card has the new standard words where it stored the old ones; else the same document. */
export function withNewGameWords<T>(document: T): T {
  const sheet = isObject(document) ? document["searchingSheet"] : undefined;
  if (!isObject(sheet) || !Array.isArray(sheet["cards"])) return document;
  const standard = SEARCHING_SHEET_DEFAULTS.cards.find((c) => c.id === "game")!;
  const cards = sheet["cards"].map((card: unknown) => {
    if (!isObject(card) || card["id"] !== "game") return card;
    const next: Doc = { ...card };
    for (const part of ["title", "text"] as const) {
      const words = card[part];
      if (!isObject(words)) continue;
      next[part] = Object.fromEntries(Object.entries(words).map(([lang, w]) => [lang, typeof w === "string" && w.trim() === OLD_GAME_WORDS[part][lang as keyof Lang] ? standard[part][lang as keyof Lang] : w]));
    }
    return next;
  });
  return { ...document, searchingSheet: { ...sheet, cards } };
}

/** The served setting: the stored one with every missing or bad value replaced by its default. */
export function searchingSheetSetting(document: Doc | null | undefined): SearchingSheet {
  const sheet = withNewGameWords(document)?.["searchingSheet"];
  const own = isObject(sheet) ? sheet : {};
  const d = SEARCHING_SHEET_DEFAULTS;
  const byId = new Map(d.cards.map((c) => [c.id, c]));
  const cards: SearchingCard[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(own["cards"]) ? own["cards"] : []) {
    if (!isObject(raw)) continue;
    const base = byId.get(raw["id"] as CardId);
    if (base === undefined || seen.has(base.id)) continue;
    seen.add(base.id);
    cards.push({
      id: base.id,
      on: typeof raw["on"] === "boolean" ? raw["on"] : base.on,
      image: validImage(raw["image"]) ? raw["image"] : null,
      title: langOf(raw["title"], base.title, LIMITS.title),
      text: langOf(raw["text"], base.text, LIMITS.text),
      button: langOf(raw["button"], base.button, LIMITS.button),
    });
  }
  for (const base of d.cards) if (!seen.has(base.id)) cards.push({ ...base, title: { ...base.title }, text: { ...base.text }, button: { ...base.button } });
  return {
    autoAdvanceSeconds: validSeconds(own["autoAdvanceSeconds"]) ? own["autoAdvanceSeconds"] : d.autoAdvanceSeconds,
    gameOn: typeof own["gameOn"] === "boolean" ? own["gameOn"] : d.gameOn,
    popupImage: validImage(own["popupImage"]) ? own["popupImage"] : null,
    cards,
  };
}

/** Why a rider document's searchingSheet is not valid (null = valid or absent). */
export function searchingSheetProblem(document: unknown): string | null {
  if (!isObject(document) || !("searchingSheet" in document)) return null;
  const own = document["searchingSheet"];
  if (!isObject(own)) return "searchingSheet must be an object { autoAdvanceSeconds, gameOn, popupImage, cards }";
  for (const key of Object.keys(own)) if (!["autoAdvanceSeconds", "gameOn", "popupImage", "cards"].includes(key)) return `searchingSheet.${key} is not a field`;
  if ("autoAdvanceSeconds" in own && !validSeconds(own["autoAdvanceSeconds"])) return "searchingSheet.autoAdvanceSeconds must be 0 (off) or a whole number 3-60";
  if ("gameOn" in own && typeof own["gameOn"] !== "boolean") return "searchingSheet.gameOn must be true or false";
  if ("popupImage" in own && own["popupImage"] !== null && !validImage(own["popupImage"])) return "searchingSheet.popupImage must be an https link or an uploaded jpeg/png/webp picture (at most 150,000 characters), or null";
  if ("cards" in own) {
    if (!Array.isArray(own["cards"]) || own["cards"].length > 4) return "searchingSheet.cards must be a list of at most 4 cards";
    const seen = new Set<string>();
    for (const [k, card] of own["cards"].entries()) {
      if (!isObject(card)) return `searchingSheet.cards[${k}] must be an object`;
      const id = card["id"];
      if (typeof id !== "string" || !(CARD_IDS as readonly string[]).includes(id)) return `searchingSheet.cards[${k}].id must be one of ${CARD_IDS.join(", ")}`;
      if (seen.has(id)) return `searchingSheet.cards: ${id} may be listed only once`;
      seen.add(id);
      for (const key of Object.keys(card)) if (!["id", "on", "image", "title", "text", "button"].includes(key)) return `searchingSheet.cards[${k}].${key} is not a field`;
      if ("on" in card && typeof card["on"] !== "boolean") return `searchingSheet.cards[${k}].on must be true or false`;
      if ("image" in card && card["image"] !== null && !validImage(card["image"])) return `searchingSheet.cards[${k}].image must be an https link or an uploaded jpeg/png/webp picture, or null`;
      for (const part of ["title", "text", "button"] as const) {
        if (!(part in card)) continue;
        const value = card[part];
        if (!isObject(value)) return `searchingSheet.cards[${k}].${part} must be { sv, fr, en }`;
        for (const [lang, text] of Object.entries(value)) {
          if (!(LANGS as readonly string[]).includes(lang)) return `searchingSheet.cards[${k}].${part}.${lang} is not a language`;
          if (!validText(text, LIMITS[part])) return `searchingSheet.cards[${k}].${part}.${lang} must be 1-${LIMITS[part]} characters`;
        }
      }
    }
  }
  return null;
}

/** GET /rider/config: searchingSheet is always served complete. */
export function withSearchingSheet(document: Doc): Doc {
  return { ...document, searchingSheet: searchingSheetSetting(document) };
}
