import { contract } from "../contract/contract.js";

/**
 * Contract v0.18.200 (contract.json#busyCategory; owner 2026-12-03 "Busy but still can book", "V1 grey Busy pill"): the
 * rider's grey busy pill on Choose your ride, per zone in the rider document (RiderAppConfig.busyLabel). GET /rider/config
 * always serves it complete (missing or bad values = the defaults); PUT / publish refuses a bad value (400 invalid_document).
 */
type Lang = { sv: string; fr: string; en: string };
export type BusyLabel = { on: boolean; text: Lang };
type Doc = Record<string, unknown>;

const FALLBACK: BusyLabel = { on: true, text: { sv: "Upptagen", fr: "Occupé", en: "Busy" } };
export const BUSY_LABEL_DEFAULTS: BusyLabel = (contract as unknown as { configDefaults: { busyLabel?: BusyLabel } }).configDefaults.busyLabel ?? FALLBACK;
export const BUSY_TEXT_MAX = 24;
const LANGS = ["sv", "fr", "en"] as const;

const isObject = (value: unknown): value is Doc => typeof value === "object" && value !== null && !Array.isArray(value);
const validText = (v: unknown): v is string => typeof v === "string" && v.trim().length >= 1 && v.length <= BUSY_TEXT_MAX;

/** The served setting: the stored one with every missing or bad value replaced by its default. */
export function busyLabelSetting(document: Doc | null | undefined): BusyLabel {
  const own = isObject(document?.["busyLabel"]) ? (document["busyLabel"] as Doc) : {};
  const text = isObject(own["text"]) ? own["text"] : {};
  const d = BUSY_LABEL_DEFAULTS;
  return {
    on: typeof own["on"] === "boolean" ? own["on"] : d.on,
    text: { sv: validText(text["sv"]) ? text["sv"] : d.text.sv, fr: validText(text["fr"]) ? text["fr"] : d.text.fr, en: validText(text["en"]) ? text["en"] : d.text.en },
  };
}

/** Why a rider document's busyLabel is not valid (null = valid or absent). */
export function busyLabelProblem(document: unknown): string | null {
  if (!isObject(document) || !("busyLabel" in document)) return null;
  const own = document["busyLabel"];
  if (!isObject(own)) return "busyLabel must be an object { on, text }";
  for (const key of Object.keys(own)) if (key !== "on" && key !== "text") return `busyLabel.${key} is not a field`;
  if ("on" in own && typeof own["on"] !== "boolean") return "busyLabel.on must be true or false";
  if ("text" in own) {
    const text = own["text"];
    if (!isObject(text)) return "busyLabel.text must be an object { sv, fr, en }";
    for (const key of Object.keys(text)) {
      if (!(LANGS as readonly string[]).includes(key)) return `busyLabel.text.${key} is not a language (sv, fr, en)`;
      if (!validText(text[key])) return `busyLabel.text.${key} must be 1-${BUSY_TEXT_MAX} characters`;
    }
  }
  return null;
}

export function withBusyLabel(document: Doc): Doc {
  return { ...document, busyLabel: busyLabelSetting(document) };
}
