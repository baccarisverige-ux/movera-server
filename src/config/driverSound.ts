import { z } from "zod";
import { contract } from "../contract/contract.js";
import type { Executor } from "../db/db.js";
import { liveDocument } from "./service.js";
import { isOfferSoundId, OFFER_SOUND_IDS } from "../push/offerSounds.js";

/**
 * Contract v0.18.346 (contract.json#driverSound; SOUND-VOICE-ACCESSIBILITY, owner 2026-12-30, answers Q1-Q9): the start
 * values of the driver app's Sound & voice and Accessibility switches, per country, in CountryRules.driverSound (the zone's
 * own country_rules, else its country's Standard), saved and published like CountryRules.chat (settings.edit /
 * settings.publish). GET /driver/config always serves DriverAppConfig.driverSound complete: a missing or bad stored value
 * is its start value, field by field. PUT / publish of country_rules refuses a bad value (400 invalid_document), checked
 * here so the rule holds whatever contract copy the schema check reads. The driver's own choice stays on the phone.
 * Battery levels (owner Q5+, 30 Dec): batteryWarnFirst 25 and batteryWarnSecond 15 (whole numbers 5-50), batteryWarnCritical
 * 5 (1-20); critical < second < first after each missing key takes its start value, else 400 invalid_request reason
 * battery_warn_order. Served: three levels out of order are served as their three start values.
 * Trip voice (owner 19:05 UTC 30 Dec "Yes, one man voice, on/off only"): tripVoice, a switch, start true (replaces the draft's
 * 10 voice ids; never released). offerSoundStart (owner ~19:20 UTC 30 Dec): one of the 11 offer sounds, start movera.
 */

export type DriverSound = {
  tripVoice: boolean;
  offerSoundStart: string;
  tripEvents: boolean;
  deviceIssues: boolean;
  batteryWarnFirst: number;
  batteryWarnSecond: number;
  batteryWarnCritical: number;
  navigationVoice: boolean;
  navigationLower: boolean;
  alwaysPlayRequests: boolean;
  flash: boolean;
  torch: boolean;
  vibrate: boolean;
  volume: number;
};

/** The owner's start values (plan 4a, 2026-12-30); the contract copy's configDefaults.driverSound wins when it has them. */
const FALLBACK: DriverSound = {
  tripVoice: true,
  offerSoundStart: "movera",
  tripEvents: true,
  deviceIssues: true,
  batteryWarnFirst: 25,
  batteryWarnSecond: 15,
  batteryWarnCritical: 5,
  navigationVoice: false,
  navigationLower: false,
  alwaysPlayRequests: true,
  flash: false,
  torch: true,
  vibrate: true,
  volume: 0.7,
};

const Volume = z.number().min(0).max(1);
const OfferSound = z.string().refine((v) => isOfferSoundId(v));
/** contract.json#driverSound.settings.ranges: whole battery percents. */
export const BATTERY_RANGES = { batteryWarnFirst: [5, 50], batteryWarnSecond: [5, 50], batteryWarnCritical: [1, 20] } as const;
const BATTERY_KEYS = ["batteryWarnFirst", "batteryWarnSecond", "batteryWarnCritical"] as const;
const Battery = (key: (typeof BATTERY_KEYS)[number]) => z.number().int().min(BATTERY_RANGES[key][0]).max(BATTERY_RANGES[key][1]);
/** Every key optional, no other key (contract.json#driverSound.settings.check). */
const DriverSoundBody = z.strictObject({
  tripVoice: z.boolean().optional(),
  offerSoundStart: OfferSound.optional(),
  tripEvents: z.boolean().optional(),
  deviceIssues: z.boolean().optional(),
  batteryWarnFirst: Battery("batteryWarnFirst").optional(),
  batteryWarnSecond: Battery("batteryWarnSecond").optional(),
  batteryWarnCritical: Battery("batteryWarnCritical").optional(),
  navigationVoice: z.boolean().optional(),
  navigationLower: z.boolean().optional(),
  alwaysPlayRequests: z.boolean().optional(),
  flash: z.boolean().optional(),
  torch: z.boolean().optional(),
  vibrate: z.boolean().optional(),
  volume: Volume.optional(),
});

const fromContract = (contract as unknown as { configDefaults: { driverSound?: unknown } }).configDefaults.driverSound;
export const DRIVER_SOUND_DEFAULTS: DriverSound = { ...FALLBACK, ...(DriverSoundBody.safeParse(fromContract).success ? (fromContract as Partial<DriverSound>) : {}) };

const BOOLEAN_KEYS = ["tripVoice", "tripEvents", "deviceIssues", "navigationVoice", "navigationLower", "alwaysPlayRequests", "flash", "torch", "vibrate"] as const;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The served setting: the stored CountryRules.driverSound with every missing or bad value replaced by its start value. */
export function driverSoundOf(rules: unknown): DriverSound {
  const raw = isObject(rules) && isObject(rules["driverSound"]) ? rules["driverSound"] : {};
  const d = DRIVER_SOUND_DEFAULTS;
  const out: DriverSound = {
    ...d,
    volume: Volume.safeParse(raw["volume"]).success ? (raw["volume"] as number) : d.volume,
  };
  for (const key of BOOLEAN_KEYS) out[key] = typeof raw[key] === "boolean" ? (raw[key] as boolean) : d[key];
  out.offerSoundStart = isOfferSoundId(raw["offerSoundStart"]) ? raw["offerSoundStart"] : d.offerSoundStart;
  for (const key of BATTERY_KEYS) out[key] = Battery(key).safeParse(raw[key]).success ? (raw[key] as number) : d[key];
  if (!(out.batteryWarnCritical < out.batteryWarnSecond && out.batteryWarnSecond < out.batteryWarnFirst)) {
    out.batteryWarnFirst = d.batteryWarnFirst;
    out.batteryWarnSecond = d.batteryWarnSecond;
    out.batteryWarnCritical = d.batteryWarnCritical;
  }
  return out;
}

/** Why a country_rules document's driverSound is not valid (null = valid or absent). */
export function driverSoundProblem(document: unknown): string | null {
  if (!isObject(document) || !("driverSound" in document)) return null;
  const parsed = DriverSoundBody.safeParse(document["driverSound"]);
  if (parsed.success) return null;
  const issue = parsed.error.issues[0];
  if (issue === undefined) return "driverSound is not valid";
  if (issue.code === "unrecognized_keys") return `driverSound.${issue.keys[0]} is not a field`;
  const path = issue.path.length > 0 ? `driverSound.${issue.path.join(".")}` : "driverSound";
  if (path === "driverSound") return "driverSound must be an object";
  if (path === "driverSound.offerSoundStart") return `driverSound.offerSoundStart must be one of ${OFFER_SOUND_IDS.join(", ")}`;
  if (path === "driverSound.volume") return "driverSound.volume must be a number from 0 to 1";
  for (const key of BATTERY_KEYS) if (path === `driverSound.${key}`) return `${path} must be a whole number from ${BATTERY_RANGES[key][0]} to ${BATTERY_RANGES[key][1]}`;
  return `${path} must be true or false`;
}

/**
 * Battery levels out of order (null = in order, absent, or not valid on their own: driverSoundProblem answers that first).
 * Compared after each missing key takes its start value (contract.json#driverSound.settings.order).
 */
export function driverSoundOrderProblem(document: unknown): { message: string; details: string[] } | null {
  if (!isObject(document) || !DriverSoundBody.safeParse(document["driverSound"]).success) return null;
  const raw = document["driverSound"] as Partial<DriverSound>;
  const d = DRIVER_SOUND_DEFAULTS;
  const first = raw.batteryWarnFirst ?? d.batteryWarnFirst;
  const second = raw.batteryWarnSecond ?? d.batteryWarnSecond;
  const critical = raw.batteryWarnCritical ?? d.batteryWarnCritical;
  if (critical < second && second < first) return null;
  return {
    message: `driverSound battery levels must be batteryWarnCritical < batteryWarnSecond < batteryWarnFirst (now ${critical}, ${second}, ${first})`,
    details: [`batteryWarnFirst=${first}`, `batteryWarnSecond=${second}`, `batteryWarnCritical=${critical}`],
  };
}

/** The zone's CountryRules.driverSound (its own country_rules, else its country's Standard), complete. */
export async function driverSoundFor(ex: Executor, zoneId: string): Promise<DriverSound> {
  return driverSoundOf((await liveDocument(ex, "country_rules", zoneId))?.document);
}
