import type { Trx } from "../db/db.js";
import { cardOf } from "./cards.js";
import { canUse } from "./enrol.js";
import { sqlGroups } from "./groupsAdapter.js";
import { promotionOffer, ridesTaken, runningPromotions, type Names, type PromotionRow } from "./store.js";
import { promotionsOn } from "./wire.js";

/**
 * v0.18.213 draft (contract.json#promotions.rider.active): GET /rider/promotions/active, the ONE promotion the rider app
 * shows (Home ticket, the band on Choose a ride). null while the switch is off in the rider's country (default), when
 * the rider has no place yet, or when no running promotion is his. The rider's country is the zone he was last seen in
 * (riders.last_seen_zone_id, set by the app's own calls); he is enrolled on this first qualifying look, like at a quote.
 * The best one: the highest percent, then the highest cap, then ending soonest, then the oldest. The PRICE is never
 * worked out from this answer: it comes from Quote.appliedDiscount only.
 */

export type ActivePromotion = {
  id: string;
  title: string;
  text?: string;
  percentOff: number;
  ridesLeft: number;
  ridesTotal: number;
  endsAt: string;
  maxDiscountMinor: number;
  minFareMinor: number;
  currency: string;
  rideTypes: string[];
  rules: string[];
  look: { bandColour: string; tagColour: string };
  /** The picture inside the Home promotion tab (cards.ts), its spoken label in the rider's language; null: none. */
  card: { id: string; urls: { "3x": string }; alt: string; width: number; height: number } | null;
};

const LANGS = ["sv", "en", "fr"] as const;
type Lang = (typeof LANGS)[number];

/** The text in the rider's language, else English, Swedish, French (the first that is filled in). */
export function inLanguage(texts: Partial<Names> | null | undefined, language: string | null | undefined): string {
  const wanted = LANGS.find((l) => l === (language ?? "").slice(0, 2).toLowerCase());
  const order: Lang[] = [...(wanted ? [wanted] : []), "en", "sv", "fr"];
  for (const l of order) {
    const value = (texts?.[l] ?? "").trim();
    if (value !== "") return value;
  }
  return "";
}

const better = (a: PromotionRow, b: PromotionRow): number =>
  b.percent_off - a.percent_off ||
  Number(b.cap_minor) - Number(a.cap_minor) ||
  a.ends_at.getTime() - b.ends_at.getTime() ||
  a.created_at.getTime() - b.created_at.getTime() ||
  (a.promotion_id < b.promotion_id ? -1 : 1);

export async function activePromotion(trx: Trx, riderId: string, now: Date): Promise<{ promotion: ActivePromotion | null }> {
  const rider = await trx
    .selectFrom("riders")
    .leftJoin("zones", "zones.zone_id", "riders.last_seen_zone_id")
    .select(["riders.language", "riders.last_seen_zone_id", "zones.country", "zones.currency"])
    .where("riders.rider_id", "=", riderId)
    .executeTakeFirst();
  if (!rider?.last_seen_zone_id || !rider.country || !rider.currency) return { promotion: null };
  if (!(await promotionsOn(trx, rider.last_seen_zone_id))) return { promotion: null };
  const groups = sqlGroups(trx);
  const mine: PromotionRow[] = [];
  for (const p of await runningPromotions(trx, rider.country, rider.last_seen_zone_id, rider.currency, now)) {
    if (await canUse(trx, groups, p, riderId, now)) mine.push(p);
  }
  const best = mine.sort(better)[0];
  if (best === undefined) return { promotion: null };
  const title = inLanguage(best.names, rider.language);
  if (title === "") return { promotion: null };
  const text = inLanguage(best.texts, rider.language);
  const offer = promotionOffer(best);
  const card = await cardOf(trx, best.card_id);
  return {
    promotion: {
      id: best.promotion_id,
      title,
      ...(text !== "" ? { text } : {}),
      percentOff: offer.percentOff,
      ridesLeft: best.rides_per_rider - (await ridesTaken(trx, best.promotion_id, riderId)),
      ridesTotal: best.rides_per_rider,
      endsAt: best.ends_at.toISOString(),
      maxDiscountMinor: offer.capMinor,
      minFareMinor: offer.minFareMinor,
      currency: best.currency,
      rideTypes: [...offer.categoryIds],
      rules: [],
      look: { bandColour: best.band_colour, tagColour: best.tag_colour },
      card: card === null ? null : { id: card.cardId, urls: card.image.urls, alt: inLanguage(card.alt, rider.language), width: card.image.width, height: card.image.height },
    },
  };
}
