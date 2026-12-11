import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { sql } from "kysely";
import type { Executor, Trx } from "../db/db.js";
import { badRequest, notFound } from "../http/errors.js";
import { API_PREFIX } from "../http/prefix.js";
import { auditPromotion, promoId } from "./audit.js";
import type { Names } from "./store.js";

/**
 * v0.18.213 draft (contract.json#promotions.cards; owner 2026-12-11): the picture inside the rider's Home promotion tab.
 * Admin keeps a small library (ready-made + uploads) and every promotion names one card. Rules of an upload: the BYTES
 * decide the type (PNG or WebP, never the file name or the part's header), exactly 360x300 px (the 120x100 pt card at
 * 3x) read from the image header, at most 400 KB, a name, and the spoken label in sv, en and fr. Nothing is decoded or
 * re-encoded on the server (no image library): the stored bytes are the checked upload. A card is never deleted, only
 * archived (a running promotion keeps showing it). The picture is public by an unguessable id and its content hash.
 */

export const CARD = { width: 360, height: 300, maxBytes: 400 * 1024, mediaTypes: ["image/png", "image/webp"] as const };
type MediaType = (typeof CARD.mediaTypes)[number];

export type CardView = {
  cardId: string;
  name: string;
  alt: Names;
  image: { urls: { "3x": string }; width: number; height: number; mediaType: MediaType; byteSize: number };
  builtIn: boolean;
  archived: boolean;
  createdAt: string;
};

type CardRow = { card_id: string; name: string; alt: Names; media_type: MediaType; width: number; height: number; byte_size: number; sha256: string; built_in: boolean; archived_at: Date | null; created_at: Date };
const COLUMNS = sql`card_id, name, alt, media_type, width, height, byte_size, sha256, built_in, archived_at, created_at`;
const EXT: Record<MediaType, string> = { "image/png": "png", "image/webp": "webp" };

/** The picture's address (relative to the API origin); the file name is the content hash, so it can be cached for good. */
export const cardUrl = (r: Pick<CardRow, "card_id" | "sha256" | "media_type">) => `${API_PREFIX}/promotions/cards/${r.card_id}/${r.sha256.slice(0, 16)}.${EXT[r.media_type]}`;

export const cardView = (r: CardRow): CardView => ({
  cardId: r.card_id,
  name: r.name,
  alt: r.alt,
  image: { urls: { "3x": cardUrl(r) }, width: r.width, height: r.height, mediaType: r.media_type, byteSize: r.byte_size },
  builtIn: r.built_in,
  archived: r.archived_at !== null,
  createdAt: r.created_at.toISOString(),
});

/** Type and pixel size from the header bytes, or null when the bytes are not a PNG / WebP picture. */
export function readImageHeader(b: Buffer): { mediaType: MediaType; width: number; height: number } | null {
  if (b.length >= 24 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && b.subarray(12, 16).toString("latin1") === "IHDR") {
    return { mediaType: "image/png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (b.length >= 30 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") {
    const chunk = b.subarray(12, 16).toString("latin1");
    if (chunk === "VP8X") return { mediaType: "image/webp", width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (chunk === "VP8 " && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) return { mediaType: "image/webp", width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (chunk === "VP8L" && b[20] === 0x2f) {
      const bits = b.readUInt32LE(21);
      return { mediaType: "image/webp", width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
    }
  }
  return null;
}

const LANGS = ["sv", "en", "fr"] as const;

function checkedWords(name: string | undefined, alt: Partial<Names> | undefined): { name: string; alt: Names } {
  const clean = (name ?? "").trim();
  if (clean === "" || clean.length > 60) throw badRequest("Give the card a name (at most 60 letters).", "card_name_required");
  const out = {} as Names;
  for (const l of LANGS) {
    const value = (alt?.[l] ?? "").trim();
    if (value === "" || value.length > 200) throw badRequest("Describe the picture in Swedish, English and French (at most 200 letters each).", "card_alt_required");
    out[l] = value;
  }
  return { name: clean, alt: out };
}

export type CardUpload = { bytes: Buffer; truncated?: boolean; name?: string; alt?: Partial<Names> };

async function insertCard(ex: Executor, id: string, words: { name: string; alt: Names }, bytes: Buffer, head: { mediaType: MediaType; width: number; height: number }, builtIn: boolean, by: string | null, now: Date): Promise<void> {
  await sql`
    INSERT INTO promotion_cards (card_id, name, alt, media_type, width, height, byte_size, sha256, bytes, built_in, created_by, created_at, updated_at)
    VALUES (${id}, ${words.name}, ${JSON.stringify(words.alt)}, ${head.mediaType}, ${head.width}, ${head.height}, ${bytes.length},
      ${createHash("sha256").update(bytes).digest("hex")}, ${bytes}, ${builtIn}, ${by}, ${now}, ${now})
    ON CONFLICT (card_id) DO NOTHING`.execute(ex);
}

export async function uploadCard(trx: Trx, who: { subjectId: string }, upload: CardUpload, now: Date): Promise<CardView> {
  const words = checkedWords(upload.name, upload.alt);
  if (upload.truncated || upload.bytes.length > CARD.maxBytes) throw badRequest(`The picture is larger than ${CARD.maxBytes / 1024} KB.`, "card_image_too_big");
  const head = readImageHeader(upload.bytes);
  if (head === null) throw badRequest("Send a PNG or WebP picture.", "card_image_bad_type");
  if (head.width !== CARD.width || head.height !== CARD.height) throw badRequest(`The picture must be exactly ${CARD.width} x ${CARD.height} pixels (it is ${head.width} x ${head.height}).`, "card_image_wrong_size");
  const id = promoId("pcd");
  await insertCard(trx, id, words, upload.bytes, head, false, who.subjectId, now);
  await auditPromotion(trx, who.subjectId, "promotion_card.upload", "promotion", id, { name: words.name, mediaType: head.mediaType, byteSize: upload.bytes.length });
  return cardView((await rowOf(trx, id))!);
}

async function rowOf(ex: Executor, cardId: string): Promise<CardRow | null> {
  return (await sql<CardRow>`SELECT ${COLUMNS} FROM promotion_cards WHERE card_id = ${cardId}`.execute(ex)).rows[0] ?? null;
}

export async function updateCard(trx: Trx, who: { subjectId: string }, cardId: string, input: { name?: string; alt?: Partial<Names>; archived?: boolean }, now: Date): Promise<CardView> {
  const row = await rowOf(trx, cardId);
  if (row === null) throw notFound("No such card.", "card_not_found");
  const words = checkedWords(input.name ?? row.name, input.alt ?? row.alt);
  const archivedAt = input.archived === undefined ? row.archived_at : input.archived ? (row.archived_at ?? now) : null;
  await sql`UPDATE promotion_cards SET name = ${words.name}, alt = ${JSON.stringify(words.alt)}, archived_at = ${archivedAt}, updated_at = ${now} WHERE card_id = ${cardId}`.execute(trx);
  await auditPromotion(trx, who.subjectId, "promotion_card.update", "promotion", cardId, { name: words.name, archived: archivedAt !== null });
  return cardView((await rowOf(trx, cardId))!);
}

/** The library, ready-made first then newest; the placeholder card is made on the first look. */
export async function listCards(ex: Executor, includeArchived: boolean, now: Date): Promise<{ cards: CardView[] }> {
  await ensurePlaceholder(ex, now);
  const rows = await sql<CardRow>`
    SELECT ${COLUMNS} FROM promotion_cards WHERE (${includeArchived} OR archived_at IS NULL) ORDER BY built_in DESC, created_at DESC, card_id`.execute(ex);
  return { cards: rows.rows.map(cardView) };
}

/** A card a promotion may name (known, not archived), else 400 card_not_found. */
export async function usableCard(ex: Executor, cardId: string): Promise<CardView> {
  const row = await rowOf(ex, cardId);
  if (row === null || row.archived_at !== null) throw badRequest("Pick a card from the library.", "card_not_found");
  return cardView(row);
}

export async function cardOf(ex: Executor, cardId: string | null | undefined): Promise<CardView | null> {
  if (!cardId) return null;
  const row = await rowOf(ex, cardId);
  return row === null ? null : cardView(row);
}

/** The bytes of GET /promotions/cards/{cardId}/{file} (the file name must carry the current content hash). */
export async function cardFile(ex: Executor, cardId: string, file: string): Promise<{ bytes: Buffer; mediaType: MediaType }> {
  const r = await sql<{ bytes: Buffer; media_type: MediaType; sha256: string; card_id: string }>`SELECT card_id, bytes, media_type, sha256 FROM promotion_cards WHERE card_id = ${cardId}`.execute(ex);
  const row = r.rows[0];
  if (row === undefined || cardUrl(row).split("/").pop() !== file) throw notFound("No such picture.", "card_not_found");
  return { bytes: row.bytes, mediaType: row.media_type };
}

/* ---------------------------------------------------------------- the ready-made placeholder */

export const PLACEHOLDER_CARD_ID = "pcd_placeholder";

function crc32(buf: Buffer): number {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/**
 * The placeholder picture until the owner sends the final artwork: a plain teal card with a lighter band, drawn here
 * (no file in the repository, no image library): a 360x300 RGB PNG of a few hundred bytes.
 */
export function placeholderPng(): Buffer {
  const { width, height } = CARD;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    const band = y >= 190 && y < 240;
    for (let x = 0; x < width; x++) {
      const at = row + 1 + x * 3;
      raw[at] = band ? 0x5e : 0x0f;
      raw[at + 1] = band ? 0xea : 0x76;
      raw[at + 2] = band ? 0xd4 : 0x6e;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

async function ensurePlaceholder(ex: Executor, now: Date): Promise<void> {
  if ((await rowOf(ex, PLACEHOLDER_CARD_ID)) !== null) return;
  const bytes = placeholderPng();
  await insertCard(ex, PLACEHOLDER_CARD_ID, { name: "Placeholder", alt: { sv: "Erbjudande från Movera", en: "An offer from Movera", fr: "Une offre de Movera" } }, bytes, readImageHeader(bytes)!, true, null, now);
}
