import { exponentOf, type CurrencyCode } from "../rules/money.js";

/**
 * TEN OF TEN, point 5 (the server is the judge, not the page): what the admin page refuses for the tip buttons, the
 * raise-offer steps and the extra waiting rules. The numbers are the page's own; change both together. As with the
 * highest prices (pricingRules.ts), what is live and unchanged is never a problem, so no scope gets stuck.
 */

type Money = { amountMinor: number; currency: string };
type Live = readonly unknown[];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isMoney = (v: unknown): v is Money => isObject(v) && typeof v["amountMinor"] === "number" && typeof v["currency"] === "string";
const major = (money: Money): number => money.amountMinor / 10 ** exponentOf(money.currency as CurrencyCode);

/** webapp/src/config/countrySettings.ts listIssues: MAX_AMOUNTS, and tipMax / raiseStepMax as they return them per currency (minor units). */
export const MAX_AMOUNTS = 8;
export const AMOUNT_MAX_MINOR: Readonly<Record<"tips" | "raiseSteps", Readonly<Record<string, number>>>> = {
  tips: { SEK: 100_000, EUR: 9_500, TND: 300_000 },
  raiseSteps: { SEK: 50_000, EUR: 4_750, TND: 150_000 },
};

const listOf = (document: unknown, key: string): Record<string, unknown>[] => {
  const list = isObject(document) ? document[key] : undefined;
  return Array.isArray(list) ? list.filter(isObject) : [];
};
const amountKey = (option: Record<string, unknown>): string => (isMoney(option["amount"]) ? `${option["amount"].amountMinor} ${option["amount"].currency}` : "");
const listKey = (list: Record<string, unknown>[]): string => list.map((option) => `${amountKey(option)} ${option["enabled"] !== false}`).join(",");

/** The problems of the tip buttons and raise-offer steps (CountryRules and RiderAppConfig), as "path: message". */
export function amountListProblems(document: unknown, live: Live): string[] {
  const problems: string[] = [];
  for (const key of ["tips", "raiseSteps"] as const) {
    const list = listOf(document, key);
    const liveLists = live.map((published) => listOf(published, key));
    const published = new Set(liveLists.flat().map(amountKey));
    list.forEach((option, index) => {
      const amount = option["amount"];
      if (!isMoney(amount) || published.has(amountKey(option))) return;
      // Each amount by its own currency: one in another currency than the scope's is not used (trips/finish.ts tipAmountsFor).
      const max = AMOUNT_MAX_MINOR[key][amount.currency];
      if (amount.amountMinor <= 0) problems.push(`${key}.${index}.amount: must be above 0`);
      else if (max !== undefined && amount.amountMinor > max) problems.push(`${key}.${index}.amount: can be at most ${major({ amountMinor: max, currency: amount.currency })} ${amount.currency}`);
    });
    if (liveLists.some((before) => before.length > 0 && listKey(before) === listKey(list))) continue;
    if (list.length > MAX_AMOUNTS) problems.push(`${key}: at most ${MAX_AMOUNTS} amounts`);
    const active = list.filter((option) => option["enabled"] !== false).map(amountKey);
    if (new Set(active).size !== active.length) problems.push(`${key}: two active amounts are the same`);
  }
  return problems;
}

/** webapp/src/dispatch/offers.ts overrideIssues: minutes, and money in whole units of ANY currency (1000 kr, 1000 EUR, 1000 DT). */
const WAITING_RANGES = { freeWaitMin: [0, 60], perMin: [0, 1000], noShowAfterMin: [1, 60], noShowFee: [0, 1000] } as const;
/** webapp/src/dispatch/offers.ts pickupWaitIssues: how far away a far pickup starts. */
const FAR_PICKUP_KM = [0.5, 50] as const;
type WaitingField = keyof typeof WAITING_RANGES;

/** The extra waiting rules of a driver document that are on (`on` missing = on), by their path. */
function waitingRulesOn(document: unknown): Map<string, Record<string, unknown>> {
  const waiting = isObject(document) && isObject(document["waiting"]) ? document["waiting"] : {};
  const types = isObject(waiting["rideTypes"]) ? waiting["rideTypes"] : {};
  const all: [string, unknown][] = [["farPickup", waiting["farPickup"]], ...(["scheduled", "airport", "event"] as const).map((id): [string, unknown] => [`rideTypes.${id}`, types[id]])];
  return new Map(all.filter((entry): entry is [string, Record<string, unknown>] => isObject(entry[1]) && entry[1]["on"] !== false));
}
/** The same number, and for money the same currency too. */
const sameValue = (a: unknown, b: unknown): boolean => (isMoney(a) && isMoney(b) ? a.amountMinor === b.amountMinor && a.currency === b.currency : a === b);

/**
 * The problems of the extra waiting rules (DriverAppConfig.waiting: far pickup, booked, airport, event). A rule that is
 * off is not checked, as on the page; a value it held while off is not live, so turning it on checks it. Money is in the
 * document's own currency; a ride does not use another one (trips/waitingRules.ts), so a live one stops no other change.
 */
export function waitingRuleProblems(document: unknown, live: unknown): string[] {
  const problems: string[] = [];
  const published = waitingRulesOn(live);
  const currency = isObject(document) ? document["currency"] : undefined;
  for (const [id, rule] of waitingRulesOn(document)) {
    const before = published.get(id);
    const same = (field: WaitingField) => before !== undefined && sameValue(before[field], rule[field]);
    for (const [field, [min, max]] of Object.entries(WAITING_RANGES) as [WaitingField, readonly [number, number]][]) {
      const given = rule[field];
      if (same(field)) continue;
      if (isMoney(given) && given.currency !== currency) {
        problems.push(`waiting.${id}.${field}: must be in ${String(currency)}`);
        continue;
      }
      const value = isMoney(given) ? major(given) : given;
      if (typeof value === "number" && (value < min || value > max)) problems.push(`waiting.${id}.${field}: must be ${min} to ${max} ${isMoney(given) ? given.currency : "minutes"}`);
    }
    const km = id === "farPickup" ? rule["km"] : undefined;
    if (typeof km === "number" && (km < FAR_PICKUP_KM[0] || km > FAR_PICKUP_KM[1]) && before?.["km"] !== km) problems.push(`waiting.farPickup.km: must be ${FAR_PICKUP_KM[0]} to ${FAR_PICKUP_KM[1]} km`);
    // Not for a booked ride: its free wait is the reservation policy's own number (the page sends it, and does not compare
    // it); the later of the two counts at pickup (trips/waitingRules.ts effectiveWaiting).
    const [free, noShow] = [rule["freeWaitMin"], rule["noShowAfterMin"]];
    if (id !== "rideTypes.scheduled" && typeof free === "number" && typeof noShow === "number" && noShow < free && !(same("freeWaitMin") && same("noShowAfterMin"))) problems.push(`waiting.${id}.noShowAfterMin: must not be before the free wait ends`);
  }
  return problems;
}
