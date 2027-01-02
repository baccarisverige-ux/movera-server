/**
 * The admin demo's publish checks for a zone's prices (Admin Pricing, zonePricing.ts validateZoneBook), on the
 * server's pricing document (contract v0.6.0 §6.2) where the contract's schema does not already say them. The
 * highest prices of that page are PRICE_MAX_MINOR below (contract.json#pricing.priceMax).
 */

import { exponentOf, type CurrencyCode } from "../rules/money.js";

type Money = { amountMinor: number; currency: string };
type Category = { base: Money; minimum: Money; maximum: Money | null } & Record<string, unknown>;
type Profile = { id: string; name: string; isDefault: boolean; days: number[]; windows: { from: string; to: string }[]; steps: { ratio: number; multiplier: number }[]; cap: number };
type Doc = {
  categories: Record<string, Category>;
  fees: Record<string, unknown>;
  fixedRoutes: { id: string; from: string; to: string; categoryId: string; price: Money; fromPlace?: unknown; toPlace?: unknown }[];
  surge: { maxMultiplier: number; smart: { activeFrom?: string; activeTo?: string; profiles: Profile[] }; scheduled: { id: string; name?: string; multiplier: number; startsAt: string; endsAt: string }[] };
};

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const MONEY_FIELDS = ["base", "perKm", "perMin", "minimum", "maximum", "extraStopFee", "stopWaitPerMin", "childSeatFee"] as const;
const SEAT_CATEGORY = "child_seat";

const isMoney = (value: unknown): value is Money => value !== null && typeof value === "object" && typeof (value as Money).amountMinor === "number";

/**
 * The highest cleaning or damage fee, in minor units per pricing currency (owner 2026-12-15 Sweden 2,000 kr, 2026-12-16
 * Q12 France 150 EUR). No maximum was decided for Tunisia, so TND has none here.
 */
export const CLEANING_FEE_MAX_MINOR: Readonly<Record<string, number>> = { SEK: 200_000, EUR: 15_000 };

/**
 * Why a save or publish of this pricing document is refused for its cleaning fee, else null. Kept out of
 * pricingProblems: the server's own rewrites (a car type archived in every zone) must not stop on a higher fee that was
 * saved before the maximum existed; that value stays as it is until an admin lowers it.
 */
export function cleaningFeeProblem(document: unknown): string | null {
  const { currency, fees } = document as { currency: string; fees: Record<string, unknown> };
  const max = CLEANING_FEE_MAX_MINOR[currency];
  const fee = fees["cleaningFee"];
  if (max === undefined || !isMoney(fee) || fee.amountMinor <= max) return null;
  return `fees.cleaningFee: the cleaning or damage fee can be at most ${max / 100} ${currency}`;
}

/** Both pricing documents have the same cleaning fee (amount and currency). */
export function sameCleaningFee(a: unknown, b: unknown): boolean {
  const [x, y] = [a, b].map((document) => (document as { fees?: Record<string, unknown> }).fees?.["cleaningFee"]);
  return isMoney(x) && isMoney(y) && x.amountMinor === y.amountMinor && x.currency === y.currency;
}

/**
 * The highest prices, in minor units per pricing currency (TEN OF TEN, point 5: the server is the judge, not the page).
 * They are the numbers the admin's Pricing page refuses above, as its own functions return them for SE, FR and TN
 * (webapp/src/pricing/zonePricing.ts: priceMax from PRICE_MAX_SEK, feeMax from FEE_MAX_SEK, routeMax from
 * ROUTE_MAX_SEK). They are there against a typing mistake, 20 to 35 times Movera's own prices. Change both together.
 */
export const PRICE_MAX_MINOR: Readonly<Record<string, { category: Readonly<Record<string, number>>; fees: Readonly<Record<string, number>>; fixedRoute: number }>> = {
  SEK: {
    category: { base: 100_000, perKm: 10_000, perMin: 5_000, "waiting.perMin": 5_000, stopWaitPerMin: 5_000, "waiting.noShowFee": 100_000, extraStopFee: 50_000, childSeatFee: 50_000, minimum: 200_000, maximum: 5_000_000 },
    fees: { airportPickup: 100_000, airportDropoff: 100_000, reservationFee: 100_000 },
    fixedRoute: 2_000_000,
  },
  EUR: {
    category: { base: 9_500, perKm: 950, perMin: 475, "waiting.perMin": 475, stopWaitPerMin: 475, "waiting.noShowFee": 9_500, extraStopFee: 4_750, childSeatFee: 4_750, minimum: 19_000, maximum: 475_000 },
    fees: { airportPickup: 9_500, airportDropoff: 9_500, reservationFee: 9_500 },
    fixedRoute: 190_000,
  },
  TND: {
    category: { base: 300_000, perKm: 30_000, perMin: 15_000, "waiting.perMin": 15_000, stopWaitPerMin: 15_000, "waiting.noShowFee": 300_000, extraStopFee: 150_000, childSeatFee: 150_000, minimum: 600_000, maximum: 15_000_000 },
    fees: { airportPickup: 300_000, airportDropoff: 300_000, reservationFee: 300_000 },
    fixedRoute: 6_000_000,
  },
};

type LimitedPrice = { path: string; amountMinor: number; max: number; key: string };
type Place = { lat?: number; lng?: number; radiusMeters?: number } | null | undefined;

/** What makes a fixed route the same route: its id, where it goes from and to, its places and its car type. */
const routeKey = (route: Doc["fixedRoutes"][number]): string =>
  JSON.stringify([route.id, route.from, route.to, route.categoryId, ...[route.fromPlace as Place, route.toPlace as Place].map((place) => [place?.lat, place?.lng, place?.radiusMeters])]);

/**
 * Every price of the document that has a highest value: where it is, the amount, that highest value, and what makes it the
 * same price in another version. A price in another currency is left out: otherCurrencyProblems refuses it.
 */
function limitedPrices(document: unknown): LimitedPrice[] {
  const doc = document as Partial<Doc> & { currency: string };
  const limits = PRICE_MAX_MINOR[doc.currency];
  if (limits === undefined) return [];
  const prices: LimitedPrice[] = [];
  const add = (path: string, value: unknown, max: number, same = path) => void (isMoney(value) && value.currency === doc.currency && prices.push({ path, amountMinor: value.amountMinor, max, key: `${same} ${value.amountMinor}` }));
  for (const [id, category] of Object.entries(doc.categories ?? {})) {
    const waiting = category["waiting"] as Record<string, unknown> | undefined;
    for (const [field, max] of Object.entries(limits.category)) add(`categories.${id}.${field}`, field.startsWith("waiting.") ? waiting?.[field.slice("waiting.".length)] : category[field], max);
  }
  for (const [fee, max] of Object.entries(limits.fees)) add(`fees.${fee}`, doc.fees?.[fee], max);
  for (const route of doc.fixedRoutes ?? []) add(`fixedRoutes.${route.id}`, route.price, limits.fixedRoute, routeKey(route));
  return prices;
}

/**
 * The prices of this document above their highest value, as "path: message". A price that `live` has at the same place
 * with the same amount is left out: it was published before the limit and may stay, a fixed route only as the same route
 * and as often as it is live. Kept out of pricingProblems for the
 * reason cleaningFeeProblem gives: the server's own rewrites must not stop on such a price.
 */
export function highPriceProblems(document: unknown, live: unknown = null): string[] {
  const { currency } = document as { currency: string };
  const sameCurrency = live !== null && (live as { currency?: string }).currency === currency;
  const published = (sameCurrency ? limitedPrices(live) : []).map((price) => price.key);
  return limitedPrices(document)
    .filter((price) => {
      if (price.amountMinor <= price.max) return false;
      const at = published.indexOf(price.key);
      if (at >= 0) published.splice(at, 1);
      return at < 0;
    })
    .map((price) => `${price.path}: can be at most ${price.max / 10 ** exponentOf(currency as CurrencyCode)} ${currency}`);
}

/**
 * The money of a settings document (pricing, country rules, the rider's and the driver's app document) that is not in the
 * document's own currency, wherever it stands: one document, one currency.
 */
export function otherCurrencyMoney(document: unknown): { path: string; money: Money }[] {
  const { currency } = document as { currency: string };
  const found: { path: string; money: Money }[] = [];
  const walk = (value: unknown, path: string): void => {
    if (value === null || typeof value !== "object") return;
    if (isMoney(value) && value.currency !== undefined) {
      if (value.currency !== currency) found.push({ path, money: value });
      return;
    }
    for (const [key, inner] of Object.entries(value)) {
      const id = Array.isArray(value) ? (inner as { id?: unknown } | null)?.id : undefined;
      walk(inner, `${path}${path ? "." : ""}${typeof id === "string" ? id : key}`);
    }
  };
  walk(document, "");
  return found;
}

/**
 * The same as "path: message". No exception for one that is already live: the fare needs one currency. Kept out of
 * pricingProblems for the reason cleaningFeeProblem gives.
 */
export const otherCurrencyProblems = (document: unknown): string[] => otherCurrencyMoney(document).map(({ path }) => `${path}: must be in ${(document as { currency: string }).currency}`);

/** Every problem that stops the document from being saved or published, as "path: message". */
export function pricingProblems(document: unknown): string[] {
  const doc = document as Doc;
  const problems: string[] = [];
  const add = (path: string, message: string) => problems.push(`${path}: ${message}`);
  for (const [id, category] of Object.entries(doc.categories)) {
    for (const field of MONEY_FIELDS) {
      const value = category[field];
      if (isMoney(value) && value.amountMinor < 0) add(`categories.${id}.${field}`, "must be 0 or more");
    }
    const waiting = category["waiting"] as { perMin?: unknown; noShowFee?: unknown } | undefined;
    for (const field of ["perMin", "noShowFee"] as const) {
      const value = waiting?.[field];
      if (isMoney(value) && value.amountMinor < 0) add(`categories.${id}.waiting.${field}`, "must be 0 or more");
    }
    // v0.7.1 (owner 2026-10-27): ONE seat fee, only on Child Seat.
    if ("babySeatFee" in category) add(`categories.${id}.babySeatFee`, "there is one seat fee (childSeatFee); the baby seat fee is gone");
    if (id !== SEAT_CATEGORY && "childSeatFee" in category) add(`categories.${id}.childSeatFee`, "a seat fee exists only on Child Seat");
    // A-O2 (owner decision): every ride starts at a real price.
    if (category.base.amountMinor === 0) add(`categories.${id}.base`, "the base fare must be above 0");
    if (category.maximum !== null && category.maximum.amountMinor > 0 && category.minimum.amountMinor > category.maximum.amountMinor) add(`categories.${id}.minimum`, "the minimum fare is higher than the maximum fare");
  }
  for (const [key, value] of Object.entries(doc.fees)) if (isMoney(value) && value.amountMinor < 0) add(`fees.${key}`, "fees must be 0 or more");
  for (const route of doc.fixedRoutes) {
    if (!route.from.trim() || !route.to.trim()) add(`fixedRoutes.${route.id}`, "a fixed route needs a from and a to place");
    if (!(route.price.amountMinor > 0)) add(`fixedRoutes.${route.id}`, "a fixed route needs a price above 0");
    // v0.18.343 (contract.json#pricing.fixedRoutePlaces): each place, when given, is a point with a radius of 50 to 5 000 m.
    for (const key of ["fromPlace", "toPlace"] as const) {
      const p = route[key] as { lat?: unknown; lng?: unknown; radiusMeters?: unknown } | null | undefined;
      if (p === undefined || p === null) continue;
      const ok = typeof p.lat === "number" && p.lat >= -90 && p.lat <= 90 && typeof p.lng === "number" && p.lng >= -180 && p.lng <= 180 && typeof p.radiusMeters === "number" && p.radiusMeters >= 50 && p.radiusMeters <= 5000;
      if (!ok) add(`fixedRoutes.${route.id}.${key}`, "a place needs a point and a radius of 50 to 5000 m");
    }
  }
  const smart = doc.surge.smart;
  if ((smart.activeFrom !== undefined && !TIME.test(smart.activeFrom)) || (smart.activeTo !== undefined && !TIME.test(smart.activeTo))) add("surge.smart.active", "active hours must be like 06:00");
  if (smart.profiles.filter((profile) => profile.isDefault).length !== 1) add("surge.smart.profiles", "smart surge needs exactly one Normal (fallback) profile");
  for (const profile of smart.profiles) {
    if (!profile.name.trim()) add(`surge.smart.${profile.id}`, "every time profile needs a name");
    if (!profile.isDefault && !profile.days.length) add(`surge.smart.${profile.id}`, "pick at least one day");
    if (profile.windows.some((window) => !TIME.test(window.from) || !TIME.test(window.to))) add(`surge.smart.${profile.id}`, "times must be like 07:00");
    profile.steps.forEach((step, index) => {
      const before = profile.steps[index - 1];
      if (before && (step.ratio <= before.ratio || step.multiplier < before.multiplier)) add(`surge.smart.${profile.id}.steps`, "each step must have a higher level and at least the same surge as the one before");
      if (step.multiplier > profile.cap) add(`surge.smart.${profile.id}.steps`, `a step is above the cap ×${profile.cap}`);
    });
  }
  for (const item of doc.surge.scheduled) {
    if (!(Date.parse(item.endsAt) > Date.parse(item.startsAt))) add(`surge.scheduled.${item.id}`, `scheduled surge "${item.name || "untitled"}" must end after it starts`);
  }
  return problems;
}
