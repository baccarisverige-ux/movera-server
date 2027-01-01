import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import { notFound } from "../http/errors.js";
import { cardOf, type CardView } from "./cards.js";
import { inCountriesOf } from "./scope.js";
import { promotionById, type Names, type PromotionRow } from "./store.js";

/**
 * v0.18.213 draft (contract.json#promotions.admin, schema Promotion): the admin view of one promotion row with its Home
 * designs, and the list (GET /admin/promotions: newest first, country / status filters, cursor paging).
 */

type Money = { amountMinor: number; currency: string };

export type PromotionView = {
  promotionId: string;
  country: string;
  zoneIds: string[];
  currency: string;
  timeZone: string;
  names: Partial<Names>;
  texts: Partial<Names>;
  audience: PromotionRow["audience"];
  groupId: string | null;
  pickedRiderIds: string[];
  percentOff: number;
  cap: Money;
  minFare: Money;
  categoryIds: string[];
  ridesPerRider: number;
  budget: Money;
  budgetUsed: Money;
  paid: Money;
  held: Money;
  maxRiders: number | null;
  minDistanceMeters: number;
  startsLocal: string;
  endsLocal: string;
  startsAt: string;
  endsAt: string;
  look: { bandColour: string; tagColour: string };
  showOnHome: boolean;
  /** The Home tab card (cards.ts). */
  cardId: string | null;
  card: CardView | null;
  designs: Array<{ designId: string; mediaId: string; enabled: boolean; descriptions: Partial<Names> }>;
  status: PromotionRow["status"];
  pausedReason: PromotionRow["paused_reason"];
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

type DesignRow = { promotion_id: string; design_id: string; media_id: string; enabled: boolean; descriptions: Partial<Names> };

async function designsOf(ex: Executor, promotionIds: readonly string[]): Promise<Map<string, PromotionView["designs"]>> {
  const map = new Map<string, PromotionView["designs"]>();
  if (promotionIds.length === 0) return map;
  const rows = await sql<DesignRow>`
    SELECT promotion_id, design_id, media_id, enabled, descriptions FROM promotion_designs
    WHERE promotion_id IN (${sql.join(promotionIds)}) ORDER BY position, design_id`.execute(ex);
  for (const d of rows.rows) {
    const list = map.get(d.promotion_id) ?? [];
    list.push({ designId: d.design_id, mediaId: d.media_id, enabled: d.enabled, descriptions: d.descriptions ?? {} });
    map.set(d.promotion_id, list);
  }
  return map;
}

export function viewOf(p: PromotionRow, designs: PromotionView["designs"], card: CardView | null = null): PromotionView {
  const money = (minor: string | number): Money => ({ amountMinor: Number(minor), currency: p.currency });
  return {
    promotionId: p.promotion_id,
    country: p.country,
    zoneIds: p.zone_ids,
    currency: p.currency,
    timeZone: p.time_zone,
    names: p.names,
    texts: p.texts,
    audience: p.audience,
    groupId: p.group_id,
    pickedRiderIds: p.picked_rider_ids,
    percentOff: p.percent_off,
    cap: money(p.cap_minor),
    minFare: money(p.min_fare_minor),
    categoryIds: p.category_ids,
    ridesPerRider: p.rides_per_rider,
    budget: money(p.budget_minor),
    budgetUsed: money(Number(p.paid_minor) + Number(p.held_minor)),
    paid: money(p.paid_minor),
    held: money(p.held_minor),
    maxRiders: p.max_riders,
    minDistanceMeters: p.min_distance_meters,
    startsLocal: p.starts_local,
    endsLocal: p.ends_local,
    startsAt: p.starts_at.toISOString(),
    endsAt: p.ends_at.toISOString(),
    look: { bandColour: p.band_colour, tagColour: p.tag_colour },
    showOnHome: p.show_on_home,
    cardId: p.card_id,
    card,
    designs,
    status: p.status,
    pausedReason: p.paused_reason,
    version: p.version,
    createdBy: p.created_by,
    createdAt: p.created_at.toISOString(),
    updatedAt: p.updated_at.toISOString(),
  };
}

/** One promotion as the admin sees it (after a write: the row the write returned). */
export async function promotionView(ex: Executor, row: PromotionRow): Promise<PromotionView> {
  return viewOf(row, (await designsOf(ex, [row.promotion_id])).get(row.promotion_id) ?? [], await cardOf(ex, row.card_id));
}

export async function readPromotion(ex: Executor, promotionId: string): Promise<PromotionView> {
  const row = await promotionById(ex, promotionId);
  if (row === null) throw notFound("No such promotion.", "promotion_not_found");
  return promotionView(ex, row);
}

export type PromotionListQuery = { country?: string | undefined; status?: PromotionRow["status"] | undefined; cursor?: string | undefined; limit: number };

const encode = (row: PromotionRow) => Buffer.from(JSON.stringify([row.created_at.toISOString(), row.promotion_id])).toString("base64url");
function decode(cursor: string | undefined): { at: Date; id: string } | null {
  if (cursor === undefined) return null;
  try {
    const [at, id] = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as [string, string];
    const date = new Date(at);
    return typeof id === "string" && !Number.isNaN(date.getTime()) ? { at: date, id } : null;
  } catch {
    return null;
  }
}

/** GET /admin/promotions: those of the admin's countries, newest first (created_at, then id), `limit` a page; nextCursor null on the last page. */
export async function listPromotions(ex: Executor, who: { zones?: readonly string[] }, q: PromotionListQuery): Promise<{ promotions: PromotionView[]; nextCursor: string | null }> {
  const after = decode(q.cursor);
  const rows = await sql<PromotionRow>`
    SELECT * FROM promotions
    WHERE (${q.country ?? null}::text IS NULL OR country = ${q.country ?? null})
      AND ${inCountriesOf(who, sql`country`)}
      AND (${q.status ?? null}::text IS NULL OR status = ${q.status ?? null})
      AND (${after?.at ?? null}::timestamptz IS NULL OR (created_at, promotion_id) < (${after?.at ?? null}::timestamptz, ${after?.id ?? ""}))
    ORDER BY created_at DESC, promotion_id DESC LIMIT ${q.limit + 1}`.execute(ex);
  const page = rows.rows.slice(0, q.limit);
  const designs = await designsOf(ex, page.map((p) => p.promotion_id));
  const cards = new Map<string, CardView | null>();
  for (const p of page) if (p.card_id && !cards.has(p.card_id)) cards.set(p.card_id, await cardOf(ex, p.card_id));
  return {
    promotions: page.map((p) => viewOf(p, designs.get(p.promotion_id) ?? [], p.card_id ? (cards.get(p.card_id) ?? null) : null)),
    nextCursor: rows.rows.length > q.limit ? encode(page[page.length - 1]!) : null,
  };
}
