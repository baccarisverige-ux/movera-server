import type { Executor } from "../db/db.js";
import { countryCards, HC, riderCard, serveOn } from "./service.js";

/**
 * v0.18.211 (contract.json#homeCards.riderConfig): RiderAppConfig.homeCards, only while the zone's country has
 * home.cards.serve on (default off: the rider config is exactly as before). Only ON cards, by order. With booking later
 * off in the zone (booking.reservationsOn false) the plan_ahead card is left out; with nothing left, homeCards is left
 * out and the app shows today's Home.
 */
export async function withHomeCards(ex: Executor, document: Record<string, unknown>, country: string): Promise<Record<string, unknown>> {
  const { homeCards: _published, ...rest } = document;
  if (!(await serveOn(ex, country))) return rest;
  const booking = document["booking"] as { reservationsOn?: unknown } | undefined;
  const bookLaterOff = booking?.reservationsOn === false;
  const cards = (await countryCards(ex, country))
    .filter((c) => c.is_on)
    .filter((c) => !(bookLaterOff && c.kind === "plan_ahead"))
    .filter((c) => c.kind === "plan_ahead" || (c.title !== null && c.body !== null && c.button !== null))
    .map(riderCard);
  if (cards.length === 0) return rest;
  return { ...rest, homeCards: { storySeconds: HC.story.storySeconds, switchMs: HC.story.switchMs, cards } };
}
